import { randomToken, sha256Hex } from '../../shared/crypto.js';
import { bearerToken, HttpError, isLoopbackHost, readJson, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { cancelEnrollment, type EnrollmentEnd } from './enrollment.js';
import { authenticateStaff, principalForUser } from './tenancy.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

/*
 * Remote sign-in links (program task sgn-2-remote-sign-in-link). A tenant admin gives ONE salesperson a one-time link
 * that opens ONE account's live sign-in screen from outside the dealership's network, for ONE open sign-in session.
 * The rules, in plain words:
 *  - The feature is off unless META_LISTER_REMOTE_SIGN_IN_ORIGIN is set. Off means: nothing under /remote-sign-in/,
 *    no link form on the Accounts page, no JSON route, and this table is never written.
 *  - Only a tenant admin or platform admin makes a link, and only while the account's sign-in session is open. A note
 *    of who authorized it is required and kept in the audit log.
 *  - The link's secret has 256 random bits and is stored only as a sha256 hash. It is shown once.
 *  - A link dies when it expires (META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES, default 30, at most 60), when staff revoke
 *    it, when a newer link replaces it, and when its sign-in session ends (finished, cancelled, expired or failed).
 *  - The first browser that uses the link is bound to it with a second secret, returned once. Any later use needs that
 *    secret, so a copy of the link is useless in another browser.
 *  - Unknown, expired, used, revoked and ended links all get the same answer.
 *  - Each use gives a single-use WebSocket ticket that lasts 60 seconds (hash stored only).
 *  - A link credential opens nothing but its own account's live screen: no staff route, no other WebSocket.
 *  - Nothing secret (link, binding, ticket, typed text) goes into a log line, the audit log or a table.
 */

export const REMOTE_SIGN_IN_PREFIX = '/remote-sign-in/';
export const LINK_MINUTES_DEFAULT = 30;
export const LINK_MINUTES_MAX = 60;
export const LINK_TICKET_SECONDS = 60;
export const AUTHORIZED_BY_LINK_MAX = 300;
/** Standing invites (sgn-4, sign-in-invites.ts): META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS, default 7, at most 30. */
export const INVITE_DAYS_DEFAULT = 7;
export const INVITE_DAYS_MAX = 30;
/** randomToken(32) is 43 base64url characters. Anything else is refused before the database is asked. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OPEN_STATES = ['REQUESTED', 'ACTIVE'];

export interface RemoteSignInSettings {
  /** The public origin people open, for example https://g10-cloud.example.ts.net. No path. */
  origin: string;
  linkMinutes: number;
  /** How long a standing invite lasts (sgn-4). Never unlimited. */
  inviteDays: number;
}

/** Why a value is not a usable public origin, in plain words, or null when it is. */
export function remoteSignInOriginProblem(value: string, opts: { allowLoopbackHttp?: boolean } = {}): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an https:// origin such as https://name.example.ts.net';
  }
  const loopbackHttp = opts.allowLoopbackHttp === true && url.protocol === 'http:' && isLoopbackHost(url.hostname.replace(/^\[|\]$/g, ''));
  if (url.protocol !== 'https:' && !loopbackHttp) return 'must start with https://';
  if (url.username || url.password) return 'must not hold a user name or password';
  if (url.search || url.hash || value.includes('?') || value.includes('#')) return 'must not hold a query or a fragment';
  if (value.replace(/\/$/, '') !== url.origin) return 'must be an origin only, with no path (for example https://name.example.ts.net)';
  return null;
}

/** Why a value is not a usable link lifetime, or null. */
export function linkMinutesProblem(raw: string): string | null {
  return /^[1-9][0-9]?$/.test(raw) && Number(raw) <= LINK_MINUTES_MAX ? null : `must be a whole number of minutes from 1 to ${LINK_MINUTES_MAX}`;
}

/** Why a value is not a usable invite lifetime, or null. */
export function inviteDaysProblem(raw: string): string | null {
  return /^[1-9][0-9]?$/.test(raw) && Number(raw) <= INVITE_DAYS_MAX ? null : `must be a whole number of days from 1 to ${INVITE_DAYS_MAX}`;
}

/** The settings from startCloudServer's option. A bad value stops the start; the error names the problem only. */
export function remoteSignInSettings(opts: {
  origin: string;
  linkMinutes?: number;
  inviteDays?: number;
  allowLoopbackHttp?: boolean;
}): RemoteSignInSettings {
  const problem = remoteSignInOriginProblem(opts.origin, opts);
  if (problem) throw new Error(`remote sign-in origin ${problem}`);
  const minutes = opts.linkMinutes ?? LINK_MINUTES_DEFAULT;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > LINK_MINUTES_MAX) throw new Error(`remote sign-in link minutes ${linkMinutesProblem(String(minutes))}`);
  const days = opts.inviteDays ?? INVITE_DAYS_DEFAULT;
  if (!Number.isInteger(days) || days < 1 || days > INVITE_DAYS_MAX) throw new Error(`remote sign-in invite days ${inviteDaysProblem(String(days))}`);
  return { origin: new URL(opts.origin).origin, linkMinutes: minutes, inviteDays: days };
}

/** What the relay does for this module: close a link's live screen when the link dies. */
export interface LinkViewerControl {
  closeLinkViewer(linkId: string): void;
  end(ended: EnrollmentEnd): void;
}

export interface RemoteSignInRuntime {
  settings: RemoteSignInSettings;
  relay: LinkViewerControl;
}

/** Set by startCloudServer when the feature is on (the same pattern as attachInventorySync). */
const runtimes = new WeakMap<Cloud, RemoteSignInRuntime>();

export function attachRemoteSignIn(cloud: Cloud, runtime: RemoteSignInRuntime): void {
  runtimes.set(cloud, runtime);
}

export function detachRemoteSignIn(cloud: Cloud, runtime: RemoteSignInRuntime): void {
  if (runtimes.get(cloud) === runtime) runtimes.delete(cloud);
}

/** The feature's runtime, or undefined when it is off. */
export function remoteSignInFor(cloud: Cloud): RemoteSignInRuntime | undefined {
  return runtimes.get(cloud);
}

function requireRuntime(cloud: Cloud): RemoteSignInRuntime {
  const runtime = runtimes.get(cloud);
  if (!runtime) throw notFound();
  return runtime;
}

export function checkAuthorizedBy(raw: string): string {
  const note = raw.trim();
  if (!note) throw new HttpError(400, 'LINK_AUTHORIZED_BY_REQUIRED', 'Say who authorized this link (name and role).');
  if (note.length > AUTHORIZED_BY_LINK_MAX) throw new HttpError(400, 'INVALID_INPUT', `The authorized-by note is at most ${AUTHORIZED_BY_LINK_MAX} characters.`);
  return note;
}

export interface CreatedLink {
  link_id: string;
  account_id: string;
  enrollment_id: string;
  /** Shown once. Never stored, logged or audited. */
  url: string;
  expires_at: string;
}

/**
 * Makes a link for the account's open sign-in session. 404 for an account in another tenant (before anything else),
 * 403 for an operator, 409 SIGN_IN_NOT_OPEN when no sign-in session is open. An older live link of the same session is
 * revoked first, and its live screen closed.
 */
export async function createSignInLink(cloud: Cloud, staff: StaffPrincipal, accountId: string, authorizedBy: string): Promise<CreatedLink> {
  const runtime = requireRuntime(cloud);
  const account = await cloud.db.one('SELECT account_id, tenant_id, dealership_id FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY', 'Only a tenant admin can make a remote sign-in link.');
  const note = checkAuthorizedBy(authorizedBy);
  const token = randomToken(32);
  const result = await cloud.db.tx(async (tx) => {
    // Lock order as in enrollment.ts: the session row first, then the account row.
    const session = await tx.one(
      "SELECT * FROM enrollment_sessions WHERE account_id = $1 AND state IN ('REQUESTED', 'ACTIVE') AND expires_at > now() FOR UPDATE",
      [accountId],
    );
    const locked = session ? await tx.one('SELECT status FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]) : null;
    if (!session || locked?.['status'] !== 'ENROLLING') {
      throw new HttpError(409, 'SIGN_IN_NOT_OPEN', 'This account has no sign-in open. Start the sign-in first, then make the link.');
    }
    const replaced = await tx.query(
      'UPDATE sign_in_links SET revoked_at = now(), revoked_by = $2 WHERE enrollment_id = $1 AND revoked_at IS NULL RETURNING link_id',
      [session['enrollment_id'], staff.userId],
    );
    for (const old of replaced) {
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'REMOTE_SIGN_IN_LINK_REVOKED',
        target: String(old['link_id']),
        data: { account_id: accountId, enrollment_id: session['enrollment_id'], reason: 'REPLACED' },
      });
    }
    const linkId = newId('rsl');
    const row = await tx.one(
      `INSERT INTO sign_in_links (link_id, tenant_id, dealership_id, account_id, enrollment_id, token_hash, created_by, authorized_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(mins => $9::int))
       RETURNING link_id, expires_at`,
      [linkId, account['tenant_id'], account['dealership_id'], accountId, session['enrollment_id'], sha256Hex(token), staff.userId, note, runtime.settings.linkMinutes],
    );
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REMOTE_SIGN_IN_LINK_CREATED',
      target: linkId,
      data: { account_id: accountId, enrollment_id: session['enrollment_id'], authorized_by: note, expires_at: iso(row!['expires_at']), role: staff.role },
    });
    return { linkId, enrollmentId: String(session['enrollment_id']), expiresAt: iso(row!['expires_at']), replaced: replaced.map((r) => String(r['link_id'])) };
  });
  for (const old of result.replaced) runtime.relay.closeLinkViewer(old);
  return {
    link_id: result.linkId,
    account_id: accountId,
    enrollment_id: result.enrollmentId,
    url: `${runtime.settings.origin}${REMOTE_SIGN_IN_PREFIX}#${token}`,
    expires_at: result.expiresAt,
  };
}

/** Ends a link at once and closes its live screen. Any staff member of the tenant may do it (a safety action). */
export async function revokeSignInLink(cloud: Cloud, staff: StaffPrincipal, linkId: string): Promise<{ link_id: string; account_id: string; revoked: boolean }> {
  const runtime = requireRuntime(cloud);
  const result = await cloud.db.tx(async (tx) => {
    const row = await tx.one('SELECT link_id, tenant_id, account_id, enrollment_id, revoked_at FROM sign_in_links WHERE link_id = $1 FOR UPDATE', [linkId]);
    if (!row) throw notFound('NO_SUCH_LINK');
    assertTenantAccess(staff, row['tenant_id']);
    if (row['revoked_at']) return { link_id: linkId, account_id: String(row['account_id']), revoked: false };
    await tx.query('UPDATE sign_in_links SET revoked_at = now(), revoked_by = $2, viewer_ticket_hash = NULL, viewer_ticket_expires_at = NULL WHERE link_id = $1', [
      linkId,
      staff.userId,
    ]);
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REMOTE_SIGN_IN_LINK_REVOKED',
      target: linkId,
      data: { account_id: row['account_id'], enrollment_id: row['enrollment_id'], reason: 'STAFF' },
    });
    return { link_id: linkId, account_id: String(row['account_id']), revoked: true };
  });
  runtime.relay.closeLinkViewer(linkId);
  return result;
}

/** Live links (not revoked, not expired, session open) by account id, for the Accounts page. Tenant-scoped. */
export async function liveLinksByAccount(cloud: Cloud, staff: StaffPrincipal): Promise<Map<string, Row>> {
  const rows = await cloud.db.query(
    `SELECT l.link_id, l.account_id, l.expires_at, l.redeemed_at FROM sign_in_links l
       JOIN enrollment_sessions s ON s.enrollment_id = l.enrollment_id
      WHERE l.revoked_at IS NULL AND l.expires_at > now() AND s.state IN ('REQUESTED', 'ACTIVE')
        AND ($1::text IS NULL OR l.tenant_id = $1)`,
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  );
  return new Map(rows.map((r) => [String(r['account_id']), r]));
}

export interface Redeemed {
  link_id: string;
  enrollment_id: string;
  /** The account's label, the only account detail the salesperson sees. */
  label: string;
  /** Single-use WebSocket ticket, 60 seconds. */
  ticket: string;
  /** Only on the first use: the browser keeps it and presents it on every later use. */
  binding?: string;
}

/** Same answer for unknown, expired, used elsewhere, revoked and ended links: null. */
export async function redeemSignInLink(cloud: Cloud, token: unknown, binding: unknown): Promise<Redeemed | null> {
  if (typeof token !== 'string' || !SECRET_PATTERN.test(token)) return null;
  if (binding !== undefined && (typeof binding !== 'string' || !SECRET_PATTERN.test(binding))) return null;
  return cloud.db.tx(async (tx) => {
    const link = await tx.one(
      `SELECT link_id, tenant_id, account_id, enrollment_id, binding_hash, (expires_at > now()) AS in_time, revoked_at
         FROM sign_in_links WHERE token_hash = $1 FOR UPDATE`,
      [sha256Hex(token)],
    );
    if (!link || link['revoked_at'] || !link['in_time']) return null;
    // A session past its own end time is over for the link, even before the reaper has marked it.
    const session = await tx.one('SELECT state, (expires_at > now()) AS in_time FROM enrollment_sessions WHERE enrollment_id = $1', [
      link['enrollment_id'],
    ]);
    if (!session || !OPEN_STATES.includes(session['state']) || !session['in_time']) return null;
    let newBinding: string | undefined;
    if (link['binding_hash'] === null) {
      // The first use binds this browser. A second browser racing for it waits on the row lock, then sees the binding.
      newBinding = randomToken(32);
      await tx.query('UPDATE sign_in_links SET redeemed_at = now(), binding_hash = $2 WHERE link_id = $1', [link['link_id'], sha256Hex(newBinding)]);
    } else if (typeof binding !== 'string' || sha256Hex(binding) !== link['binding_hash']) {
      return null;
    }
    const ticket = randomToken(32);
    await tx.query(
      `UPDATE sign_in_links SET viewer_ticket_hash = $2, viewer_ticket_expires_at = now() + make_interval(secs => $3::int) WHERE link_id = $1`,
      [link['link_id'], sha256Hex(ticket), LINK_TICKET_SECONDS],
    );
    const account = await tx.one('SELECT display_name FROM accounts WHERE account_id = $1', [link['account_id']]);
    await audit(tx, {
      tenantId: link['tenant_id'],
      actorType: 'sign_in_link',
      actorId: link['link_id'],
      action: 'REMOTE_SIGN_IN_LINK_USED',
      target: String(link['enrollment_id']),
      data: { account_id: link['account_id'], first_use: newBinding !== undefined },
    });
    return {
      link_id: String(link['link_id']),
      enrollment_id: String(link['enrollment_id']),
      label: String(account?.['display_name'] ?? ''),
      ticket,
      ...(newBinding ? { binding: newBinding } : {}),
    };
  });
}

/** Uses up a WebSocket ticket. Null unless the ticket is unused, in time, and its link and session (state and end time) still live. */
export async function redeemLinkTicket(cloud: Cloud, ticket: string): Promise<{ link_id: string; enrollment_id: string } | null> {
  if (!SECRET_PATTERN.test(ticket)) return null;
  return cloud.db.tx(async (tx) => {
    const row = await tx.one(
      `UPDATE sign_in_links SET viewer_ticket_hash = NULL, viewer_ticket_expires_at = NULL
        WHERE viewer_ticket_hash = $1 AND viewer_ticket_expires_at > now() AND revoked_at IS NULL AND expires_at > now()
          AND EXISTS (SELECT 1 FROM enrollment_sessions s
                       WHERE s.enrollment_id = sign_in_links.enrollment_id AND s.state IN ('REQUESTED', 'ACTIVE') AND s.expires_at > now())
        RETURNING link_id, tenant_id, account_id, enrollment_id`,
      [sha256Hex(ticket)],
    );
    if (!row) return null;
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'sign_in_link',
      actorId: row['link_id'],
      action: 'REMOTE_SIGN_IN_VIEWER_CONNECTED',
      target: String(row['enrollment_id']),
      data: { account_id: row['account_id'] },
    });
    return { link_id: String(row['link_id']), enrollment_id: String(row['enrollment_id']) };
  });
}

/** Which of these links are still live (not revoked, not expired). The session's own end is handled by the relay. */
export async function liveLinkIds(cloud: Cloud, linkIds: string[]): Promise<Set<string>> {
  if (linkIds.length === 0) return new Set();
  const rows = await cloud.db.query(
    'SELECT link_id FROM sign_in_links WHERE link_id = ANY($1::text[]) AND revoked_at IS NULL AND expires_at > now()',
    [linkIds],
  );
  return new Set(rows.map((r) => String(r['link_id'])));
}

/**
 * The salesperson pressed Cancel on the link's page. enrollment.ts takes a staff principal, so the session is cancelled
 * in the name of the staff member who made the link (that is who the session's audit entry names); this module adds
 * its own entry saying the link's viewer asked for it.
 * Staff users have no turned-off or removed state in this schema (no code changes or deletes a staff_users row, and
 * sign_in_links.created_by references it), so there is nothing more to check about the creator. A cancel only takes
 * access away, and the extra audit entry records that the link's viewer asked for it.
 */
export async function cancelByLink(cloud: Cloud, linkId: string): Promise<EnrollmentEnd | null> {
  const link = await cloud.db.one(
    'SELECT link_id, tenant_id, account_id, enrollment_id, created_by, revoked_at, (expires_at > now()) AS in_time FROM sign_in_links WHERE link_id = $1',
    [linkId],
  );
  if (!link || link['revoked_at'] || !link['in_time']) return null;
  const creator = await cloud.db.one('SELECT user_id, tenant_id, role FROM staff_users WHERE user_id = $1', [link['created_by']]);
  if (!creator) return null;
  const ended = await cancelEnrollment(cloud, principalForUser(creator), String(link['enrollment_id']));
  await audit(cloud.db, {
    tenantId: link['tenant_id'],
    actorType: 'sign_in_link',
    actorId: linkId,
    action: 'REMOTE_SIGN_IN_CANCELLED_BY_LINK',
    target: String(link['enrollment_id']),
    data: { account_id: link['account_id'], on_behalf_of: link['created_by'] },
  });
  return ended;
}

/** Only staff bearer tokens, as in admin-api.ts. A link, binding or ticket is never a staff token. */
async function staffFrom(cloud: Cloud, ctx: RouteContext): Promise<StaffPrincipal> {
  const token = bearerToken(ctx.req);
  const staff = token ? await authenticateStaff(cloud, token) : null;
  if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
  return staff;
}

/** JSON staff routes, registered by startCloudServer only when the feature is on. */
export function remoteSignInRoutes(router: Router, cloud: Cloud): void {
  router.post('/v1/admin/accounts/:accountId/remote-sign-in-links', async (ctx) => {
    const staff = await staffFrom(cloud, ctx);
    const body = await readJson<{ authorized_by?: unknown }>(ctx.req, 10_000);
    const note = typeof body.authorized_by === 'string' ? body.authorized_by : '';
    sendJson(ctx.res, 201, await createSignInLink(cloud, staff, ctx.params['accountId']!, note));
  });
  router.post('/v1/admin/remote-sign-in-links/:linkId/revoke', async (ctx) => {
    const staff = await staffFrom(cloud, ctx);
    sendJson(ctx.res, 200, await revokeSignInLink(cloud, staff, ctx.params['linkId']!));
  });
}
