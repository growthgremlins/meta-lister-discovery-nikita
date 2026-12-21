import { randomToken, sha256Hex } from '../../shared/crypto.js';
import { bearerToken, HttpError, readJson, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { cancelEnrollment, ENROLLMENT_LIMITS, SESSION_CHECK_ONLINE_WITHIN_SECONDS, signInStartRefusal, startEnrollment } from './enrollment.js';
import { checkAuthorizedBy, remoteSignInFor, REMOTE_SIGN_IN_PREFIX, type RemoteSignInRuntime } from './sign-in-links.js';
import { authenticateStaff, principalForUser } from './tenancy.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

/*
 * Standing remote sign-in invites (program task sgn-4-standing-sign-in-invite), next to the session links of
 * sign-in-links.ts, whose rules stay as they are. The rules, in plain words:
 *  - Off unless META_LISTER_REMOTE_SIGN_IN_ORIGIN is set, like the links.
 *  - Only a tenant admin or platform admin makes an invite, for ONE account, with the same required "Authorized by" note.
 *    No sign-in needs to be open. A newer invite for the same account replaces the older one.
 *  - The address, shown once, is <origin>/remote-sign-in/#invite.<secret>: the secret has 256 random bits, only its
 *    sha256 is stored, and the "invite." in front tells the page it is not a session link.
 *  - An invite lasts META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS (default 7, at most 30). It ends sooner when staff turn it
 *    off, when a newer invite replaces it, when its account is disabled or leaves the states that can start a sign-in,
 *    and for good when a sign-in it started finishes (the account becomes READY through it).
 *  - Any browser that holds the address can open it while it is alive (owner decision D51, task sgn-8: no
 *    first-browser claim). Each open hands that browser a binding secret (hash only) unless it presents the current
 *    one; the newest binding replaces the older, so the latest browser to open the invite holds it. Start and Continue
 *    need the current binding, and the session link they make replaces the session's earlier links (whose live screens
 *    close): the latest browser takes an open sign-in over.
 *  - Start opens a fresh sign-in through startEnrollment, the path staff use (account state, one open sign-in per
 *    account and per box, the Facebook sign-in setting, the session's limits), after checking the box is online. The
 *    session is requested in the name of the staff member who made the invite (enrollment_sessions.requested_by is a
 *    staff user); this module's own audit entry says the invite started it.
 *  - The live screen then comes through an ordinary sign_in_links row made for that session, already bound to the
 *    invite's current binding: the existing redeem and viewer ticket path, with nothing new on the WebSocket side.
 *  - An invite never sees a sign-in it did not start: with any other session open on the account, Start says so.
 *  - At most INVITE_STARTS_PER_DAY starts per invite in any 24 hours. Refused starts do not count.
 *  - Nothing secret (invite, binding, link, ticket) goes into a log line, the audit log or a table.
 *
 * Lock order, the same as everywhere else: sessions first, then accounts, then invites (enrollment.ts's closeOut marks
 * an invite consumed while it holds the session lock).
 */

export const INVITE_FRAGMENT_PREFIX = 'invite.';
export const INVITE_STARTS_PER_DAY = 6;
/** The account states an invite stays alive in: those that can start a sign-in, and a sign-in in progress. */
export const INVITE_ACCOUNT_STATES = ['PENDING_ENROLLMENT', 'NEEDS_ATTENTION', 'ENROLLING'];
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const OPEN_STATES = ['REQUESTED', 'ACTIVE'];
/** A link made for an invite's session outlives the session's own longest life; the session's end kills it first. */
const INVITE_LINK_SECONDS = ENROLLMENT_LIMITS.requestSeconds + ENROLLMENT_LIMITS.maxSeconds;

function requireRuntime(cloud: Cloud): RemoteSignInRuntime {
  const runtime = remoteSignInFor(cloud);
  if (!runtime) throw notFound();
  return runtime;
}

export interface CreatedInvite {
  invite_id: string;
  account_id: string;
  /** Shown once. Never stored, logged or audited. */
  url: string;
  expires_at: string;
}

/** Revokes these links (an invite ended) and audits each. Returns the ids actually revoked. */
async function revokeInviteLinks(tx: Db, rows: Row[], actor: { type: string; id: string | null }, revokedBy: string | null): Promise<string[]> {
  const revoked: string[] = [];
  for (const row of rows) {
    if (!row['link_id']) continue;
    const done = await tx.one(
      'UPDATE sign_in_links SET revoked_at = now(), revoked_by = $2, viewer_ticket_hash = NULL, viewer_ticket_expires_at = NULL WHERE link_id = $1 AND revoked_at IS NULL RETURNING link_id, enrollment_id',
      [row['link_id'], revokedBy],
    );
    if (!done) continue;
    revoked.push(String(done['link_id']));
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: actor.type,
      actorId: actor.id,
      action: 'REMOTE_SIGN_IN_LINK_REVOKED',
      target: String(done['link_id']),
      data: { account_id: row['account_id'], enrollment_id: done['enrollment_id'], reason: 'INVITE_ENDED', invite_id: row['invite_id'] },
    });
  }
  return revoked;
}

/**
 * Makes an invite for one account. 404 for an account in another tenant (before anything else), 403 for an operator,
 * 400 without the note, 409 when the account cannot start a sign-in at all (disabled, already signed in, no sign-in
 * path). An older live invite of the account is revoked (REPLACED) and the live screen of its link closed.
 */
export async function createSignInInvite(cloud: Cloud, staff: StaffPrincipal, accountId: string, authorizedBy: string): Promise<CreatedInvite> {
  const runtime = requireRuntime(cloud);
  const account = await cloud.db.one('SELECT account_id, tenant_id FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY', 'Only a tenant admin can make a remote sign-in invite.');
  const note = checkAuthorizedBy(authorizedBy);
  const token = randomToken(32);
  const result = await cloud.db.tx(async (tx) => {
    // The account row serializes two invites made at once for the same account.
    const locked = (await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]))!;
    const refusal = signInStartRefusal(locked, { facebookSignIn: cloud.config.facebookSignIn });
    if (refusal) throw refusal;
    const replaced = await tx.query(
      `UPDATE sign_in_invites SET revoked_at = now(), revoked_by = $2, revoke_reason = 'REPLACED'
        WHERE account_id = $1 AND revoked_at IS NULL AND consumed_at IS NULL
        RETURNING invite_id, tenant_id, account_id, link_id`,
      [accountId, staff.userId],
    );
    for (const old of replaced) {
      await audit(tx, {
        tenantId: locked['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'REMOTE_SIGN_IN_INVITE_REVOKED',
        target: String(old['invite_id']),
        data: { account_id: accountId, reason: 'REPLACED' },
      });
    }
    const closed = await revokeInviteLinks(tx, replaced, { type: 'staff', id: staff.userId }, staff.userId);
    const inviteId = newId('rsi');
    const row = await tx.one(
      `INSERT INTO sign_in_invites (invite_id, tenant_id, dealership_id, account_id, token_hash, created_by, authorized_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8::int))
       RETURNING expires_at`,
      [inviteId, locked['tenant_id'], locked['dealership_id'], accountId, sha256Hex(token), staff.userId, note, runtime.settings.inviteDays],
    );
    await audit(tx, {
      tenantId: locked['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REMOTE_SIGN_IN_INVITE_CREATED',
      target: inviteId,
      data: { account_id: accountId, authorized_by: note, expires_at: iso(row!['expires_at']), role: staff.role },
    });
    return { inviteId, expiresAt: iso(row!['expires_at']), closed };
  });
  for (const linkId of result.closed) runtime.relay.closeLinkViewer(linkId);
  return {
    invite_id: result.inviteId,
    account_id: accountId,
    url: `${runtime.settings.origin}${REMOTE_SIGN_IN_PREFIX}#${INVITE_FRAGMENT_PREFIX}${token}`,
    expires_at: result.expiresAt,
  };
}

/**
 * Turns an invite off at once and closes the live screen of its link. Any staff member of the tenant may do it (a
 * safety action). A sign-in the invite started stays open for staff to watch or cancel.
 */
export async function revokeSignInInvite(cloud: Cloud, staff: StaffPrincipal, inviteId: string): Promise<{ invite_id: string; account_id: string; revoked: boolean }> {
  const runtime = requireRuntime(cloud);
  const result = await cloud.db.tx(async (tx) => {
    const row = await tx.one('SELECT invite_id, tenant_id, account_id, link_id, revoked_at, consumed_at FROM sign_in_invites WHERE invite_id = $1 FOR UPDATE', [
      inviteId,
    ]);
    if (!row) throw notFound('NO_SUCH_INVITE');
    assertTenantAccess(staff, row['tenant_id']);
    if (row['revoked_at'] || row['consumed_at']) return { invite_id: inviteId, account_id: String(row['account_id']), revoked: false, closed: [] as string[] };
    await tx.query("UPDATE sign_in_invites SET revoked_at = now(), revoked_by = $2, revoke_reason = 'STAFF' WHERE invite_id = $1", [inviteId, staff.userId]);
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REMOTE_SIGN_IN_INVITE_REVOKED',
      target: inviteId,
      data: { account_id: row['account_id'], reason: 'STAFF' },
    });
    const closed = await revokeInviteLinks(tx, [row], { type: 'staff', id: staff.userId }, staff.userId);
    return { invite_id: inviteId, account_id: String(row['account_id']), revoked: true, closed };
  });
  for (const linkId of result.closed) runtime.relay.closeLinkViewer(linkId);
  return { invite_id: result.invite_id, account_id: result.account_id, revoked: result.revoked };
}

/** Live invites (not revoked, not used up, not expired) by account id, for the Accounts page. Tenant-scoped. */
export async function liveInvitesByAccount(cloud: Cloud, staff: StaffPrincipal): Promise<Map<string, Row>> {
  const rows = await cloud.db.query(
    `SELECT invite_id, account_id, expires_at, redeemed_at FROM sign_in_invites
      WHERE revoked_at IS NULL AND consumed_at IS NULL AND expires_at > now()
        AND ($1::text IS NULL OR tenant_id = $1)`,
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  );
  return new Map(rows.map((r) => [String(r['account_id']), r]));
}

/**
 * Run by the cloud's timer: live invites whose account left the states that can start a sign-in (disabled, or signed
 * in some other way) are revoked for good, with their links. Returns the links whose live screens should close.
 */
export async function endIneligibleInvites(cloud: Cloud): Promise<string[]> {
  return cloud.db.tx(async (tx) => {
    const rows = await tx.query(
      `UPDATE sign_in_invites i SET revoked_at = now(), revoke_reason = 'ACCOUNT_STATE'
         FROM accounts a
        WHERE a.account_id = i.account_id AND i.revoked_at IS NULL AND i.consumed_at IS NULL AND i.expires_at > now()
          AND a.status <> ALL($1::text[])
        RETURNING i.invite_id, i.tenant_id, i.account_id, i.link_id, a.status AS account_status`,
      [INVITE_ACCOUNT_STATES],
    );
    for (const row of rows) await auditAccountStateEnd(tx, row);
    return revokeInviteLinks(tx, rows, { type: 'system', id: null }, null);
  });
}

async function auditAccountStateEnd(tx: Db, row: Row): Promise<void> {
  await audit(tx, {
    tenantId: row['tenant_id'],
    actorType: 'system',
    actorId: null,
    action: 'REMOTE_SIGN_IN_INVITE_REVOKED',
    target: String(row['invite_id']),
    data: { account_id: row['account_id'], reason: 'ACCOUNT_STATE', account_status: row['account_status'] },
  });
}

type LockedInvite = { invite: Row; session: Row | null };

/**
 * Locks the invite named by the secret in the module's lock order: its last session first (when it has one), then
 * the invite. Null for an unknown secret. 'RACE' when another start of the same invite moved it on meanwhile.
 */
async function lockInvite(tx: Db, token: string): Promise<LockedInvite | 'RACE' | null> {
  const hash = sha256Hex(token);
  const peek = await tx.one('SELECT enrollment_id FROM sign_in_invites WHERE token_hash = $1', [hash]);
  if (!peek) return null;
  const session = peek['enrollment_id']
    ? ((await tx.one('SELECT *, (expires_at > now()) AS fresh FROM enrollment_sessions WHERE enrollment_id = $1 FOR UPDATE', [peek['enrollment_id']])) ?? null)
    : null;
  const invite = await tx.one(
    `SELECT i.*, (i.expires_at > now()) AS in_time, a.status AS account_status, a.display_name, a.device_id
       FROM sign_in_invites i JOIN accounts a ON a.account_id = i.account_id
      WHERE i.token_hash = $1 FOR UPDATE OF i`,
    [hash],
  );
  if (!invite) return null;
  if ((invite['enrollment_id'] ?? null) !== (peek['enrollment_id'] ?? null)) return 'RACE';
  return { invite, session };
}

/**
 * The invite is alive and its account can still start a sign-in. An invite whose account has left those states is
 * revoked here and now (the timer would do it a moment later), so the answer never depends on the timer's timing.
 */
async function aliveOrEnd(tx: Db, invite: Row): Promise<boolean> {
  if (invite['revoked_at'] || invite['consumed_at'] || !invite['in_time']) return false;
  if (INVITE_ACCOUNT_STATES.includes(String(invite['account_status']))) return true;
  await tx.query("UPDATE sign_in_invites SET revoked_at = now(), revoke_reason = 'ACCOUNT_STATE' WHERE invite_id = $1", [invite['invite_id']]);
  await auditAccountStateEnd(tx, invite);
  await revokeInviteLinks(tx, [invite], { type: 'system', id: null }, null);
  return false;
}

const validSecret = (value: unknown): value is string => typeof value === 'string' && SECRET_PATTERN.test(value);
const ownOpen = (session: Row | null): boolean => Boolean(session && OPEN_STATES.includes(session['state']) && session['fresh']);

export interface OpenedInvite {
  /** The account's label, the only account detail the salesperson sees. */
  label: string;
  /** True while a sign-in this invite started is still open (the page offers to continue it). */
  open: boolean;
  /**
   * A new binding, whenever the browser did not present the current one: the browser keeps it (replacing any it had)
   * and presents it on every later use. Absent when the presented binding is the current one.
   */
  binding?: string;
}

/**
 * Same answer (null) for unknown, expired, turned-off, replaced and used-up invites. A live invite opens in any browser
 * (D51, sgn-8): a missing, malformed or outdated binding is not refused but replaced by a new one.
 */
export async function openSignInInvite(cloud: Cloud, token: unknown, binding: unknown): Promise<OpenedInvite | null> {
  requireRuntime(cloud);
  if (!validSecret(token)) return null;
  return cloud.db.tx(async (tx) => {
    const locked = await lockInvite(tx, token);
    if (locked === null) return null;
    if (locked === 'RACE') return null;
    const { invite, session } = locked;
    if (!(await aliveOrEnd(tx, invite))) return null;
    let newBinding: string | undefined;
    const current = invite['binding_hash'] !== null && validSecret(binding) && sha256Hex(binding) === invite['binding_hash'];
    if (!current) {
      // A first open, or another browser (or an outdated binding): this browser gets a new binding and becomes the latest.
      // Two opens at once queue on the row lock; the later one wins. redeemed_at keeps the first open's time.
      const rebind = invite['binding_hash'] !== null;
      newBinding = randomToken(32);
      await tx.query('UPDATE sign_in_invites SET redeemed_at = COALESCE(redeemed_at, now()), binding_hash = $2 WHERE invite_id = $1', [
        invite['invite_id'],
        sha256Hex(newBinding),
      ]);
      await audit(tx, {
        tenantId: invite['tenant_id'],
        actorType: 'sign_in_invite',
        actorId: invite['invite_id'],
        action: 'REMOTE_SIGN_IN_INVITE_OPENED',
        target: String(invite['invite_id']),
        data: rebind ? { account_id: invite['account_id'], rebind: true } : { account_id: invite['account_id'] },
      });
    }
    return { label: String(invite['display_name'] ?? ''), open: ownOpen(session), ...(newBinding ? { binding: newBinding } : {}) };
  });
}

/** Why Start did not open a sign-in, as the page words it. The invite stays usable for every code but NOT_VALID. */
export type InviteStartRefusal = 'NOT_VALID' | 'DEVICE_OFFLINE' | 'SIGN_IN_OPEN' | 'ACCOUNT_BUSY' | 'CANNOT_START' | 'START_LIMIT';
export type InviteStart = { ok: true; link: string; resumed: boolean } | { ok: false; code: InviteStartRefusal };

/** startEnrollment's refusals, as the page's plain words. */
function refusalFor(code: string): InviteStartRefusal {
  if (code === 'DEVICE_BUSY_SIGNING_IN' || code === 'SESSION_CHECK_OPEN') return 'SIGN_IN_OPEN';
  if (code === 'ACCOUNT_BUSY') return 'ACCOUNT_BUSY';
  return 'CANNOT_START';
}

/**
 * Makes the session link for the invite's session, bound to the invite's current binding (the latest browser to open
 * it), and revokes the session's earlier links: their live screens close, so the latest browser takes the sign-in over.
 * The caller holds the session lock.
 */
async function linkForSession(tx: Db, invite: Row, enrollmentId: string): Promise<{ linkId: string; token: string; replaced: string[] }> {
  const replaced = await tx.query(
    'UPDATE sign_in_links SET revoked_at = now(), viewer_ticket_hash = NULL, viewer_ticket_expires_at = NULL WHERE enrollment_id = $1 AND revoked_at IS NULL RETURNING link_id',
    [enrollmentId],
  );
  for (const old of replaced) {
    await audit(tx, {
      tenantId: invite['tenant_id'],
      actorType: 'sign_in_invite',
      actorId: invite['invite_id'],
      action: 'REMOTE_SIGN_IN_LINK_REVOKED',
      target: String(old['link_id']),
      data: { account_id: invite['account_id'], enrollment_id: enrollmentId, reason: 'REPLACED' },
    });
  }
  const token = randomToken(32);
  const linkId = newId('rsl');
  await tx.query(
    `INSERT INTO sign_in_links (link_id, tenant_id, dealership_id, account_id, enrollment_id, token_hash, created_by, authorized_by, expires_at,
                                redeemed_at, binding_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9::int), now(), $10)`,
    [
      linkId,
      invite['tenant_id'],
      invite['dealership_id'],
      invite['account_id'],
      enrollmentId,
      sha256Hex(token),
      invite['created_by'],
      invite['authorized_by'],
      INVITE_LINK_SECONDS,
      invite['binding_hash'],
    ],
  );
  await tx.query('UPDATE sign_in_invites SET link_id = $2 WHERE invite_id = $1', [invite['invite_id'], linkId]);
  await audit(tx, {
    tenantId: invite['tenant_id'],
    actorType: 'sign_in_invite',
    actorId: invite['invite_id'],
    action: 'REMOTE_SIGN_IN_LINK_CREATED',
    target: linkId,
    data: { account_id: invite['account_id'], enrollment_id: enrollmentId, invite_id: invite['invite_id'] },
  });
  return { linkId, token, replaced: replaced.map((r) => String(r['link_id'])) };
}

/**
 * The salesperson pressed Start. With the invite's own sign-in still open it continues that one (a fresh link, not a
 * new start). Otherwise it opens a new sign-in through startEnrollment, after the online check and the start limit.
 * The answer's link is a session-link secret already bound to this browser: the page redeems it the usual way. Only
 * the invite's current binding works here; a browser whose binding was replaced must open the invite again first.
 */
export async function startFromInvite(cloud: Cloud, token: unknown, binding: unknown): Promise<InviteStart> {
  const runtime = requireRuntime(cloud);
  if (!validSecret(token) || !validSecret(binding)) return { ok: false, code: 'NOT_VALID' };
  type Held = { startId: string; inviteId: string; accountId: string; createdBy: string };
  type Done = { done: InviteStart; closed?: string[] };
  const first = await cloud.db.tx(async (tx): Promise<Held | Done> => {
    const locked = await lockInvite(tx, token);
    if (locked === null) return { done: { ok: false, code: 'NOT_VALID' } };
    if (locked === 'RACE') return { done: { ok: false, code: 'SIGN_IN_OPEN' } };
    const { invite, session } = locked;
    if (!(await aliveOrEnd(tx, invite))) return { done: { ok: false, code: 'NOT_VALID' } };
    if (invite['binding_hash'] === null || sha256Hex(binding) !== invite['binding_hash']) return { done: { ok: false, code: 'NOT_VALID' } };
    if (ownOpen(session)) {
      const made = await linkForSession(tx, invite, String(session!['enrollment_id']));
      return { done: { ok: true, link: made.token, resumed: true }, closed: made.replaced };
    }
    // Any other open sign-in or check on this account is not the invite's to see.
    const other = await tx.one(
      "SELECT 1 FROM enrollment_sessions WHERE account_id = $1 AND state IN ('REQUESTED', 'ACTIVE') AND expires_at > now() LIMIT 1",
      [invite['account_id']],
    );
    if (other) return { done: { ok: false, code: 'SIGN_IN_OPEN' } };
    const device = await tx.one(
      `SELECT status, (last_seen_at IS NOT NULL AND last_seen_at > now() - make_interval(secs => $2)) AS online FROM devices WHERE device_id = $1`,
      [invite['device_id'], SESSION_CHECK_ONLINE_WITHIN_SECONDS],
    );
    if (device?.['status'] !== 'ACTIVE') return { done: { ok: false, code: 'CANNOT_START' } };
    if (device['online'] !== true) return { done: { ok: false, code: 'DEVICE_OFFLINE' } };
    const recent = await tx.one(
      "SELECT count(*)::int AS n FROM sign_in_invite_starts WHERE invite_id = $1 AND started_at > now() - interval '24 hours'",
      [invite['invite_id']],
    );
    if (Number(recent?.['n'] ?? 0) >= INVITE_STARTS_PER_DAY) return { done: { ok: false, code: 'START_LIMIT' } };
    // The start is held here, under the invite's lock, so two Starts at once cannot both pass the limit.
    const startId = newId('rss');
    await tx.query('INSERT INTO sign_in_invite_starts (start_id, invite_id) VALUES ($1, $2)', [startId, invite['invite_id']]);
    return { startId, inviteId: String(invite['invite_id']), accountId: String(invite['account_id']), createdBy: String(invite['created_by']) };
  });
  if ('done' in first) {
    for (const linkId of first.closed ?? []) runtime.relay.closeLinkViewer(linkId);
    return first.done;
  }
  const dropStart = () => cloud.db.query('DELETE FROM sign_in_invite_starts WHERE start_id = $1', [first.startId]);
  const creator = await cloud.db.one('SELECT user_id, tenant_id, role FROM staff_users WHERE user_id = $1', [first.createdBy]);
  if (!creator) {
    await dropStart();
    return { ok: false, code: 'CANNOT_START' };
  }
  const principal = principalForUser(creator);
  let started: { enrollment: Row; created: boolean };
  try {
    started = await startEnrollment(cloud, principal, first.accountId);
  } catch (err) {
    await dropStart();
    if (err instanceof HttpError) return { ok: false, code: refusalFor(err.code) };
    throw err;
  }
  const enrollmentId = String(started.enrollment['enrollment_id']);
  if (!started.created) {
    // Someone opened a sign-in between the check above and this start: not the invite's to see.
    await dropStart();
    return { ok: false, code: 'SIGN_IN_OPEN' };
  }
  const bound = await cloud.db.tx(async (tx) => {
    await tx.one('SELECT enrollment_id FROM enrollment_sessions WHERE enrollment_id = $1 FOR UPDATE', [enrollmentId]);
    const invite = await tx.one('SELECT * FROM sign_in_invites WHERE invite_id = $1 FOR UPDATE', [first.inviteId]);
    if (!invite || invite['revoked_at'] || invite['consumed_at']) return null;
    await tx.query('UPDATE sign_in_invite_starts SET enrollment_id = $2 WHERE start_id = $1', [first.startId, enrollmentId]);
    await tx.query('UPDATE sign_in_invites SET enrollment_id = $2 WHERE invite_id = $1', [first.inviteId, enrollmentId]);
    const made = await linkForSession(tx, invite, enrollmentId);
    const count = await tx.one(
      "SELECT count(*)::int AS n FROM sign_in_invite_starts WHERE invite_id = $1 AND started_at > now() - interval '24 hours'",
      [first.inviteId],
    );
    await audit(tx, {
      tenantId: invite['tenant_id'],
      actorType: 'sign_in_invite',
      actorId: first.inviteId,
      action: 'REMOTE_SIGN_IN_INVITE_USED',
      target: enrollmentId,
      data: { account_id: invite['account_id'], on_behalf_of: invite['created_by'], starts_in_24h: Number(count?.['n'] ?? 0) },
    });
    return made;
  });
  if (!bound) {
    // Staff turned the invite off while the start was being made: the new sign-in is closed again at once.
    await cancelEnrollment(cloud, principal, enrollmentId).then((ended) => runtime.relay.end(ended));
    return { ok: false, code: 'NOT_VALID' };
  }
  return { ok: true, link: bound.token, resumed: false };
}

/** Only staff bearer tokens, as in admin-api.ts. An invite, binding, link or ticket is never a staff token. */
async function staffFrom(cloud: Cloud, ctx: RouteContext): Promise<StaffPrincipal> {
  const token = bearerToken(ctx.req);
  const staff = token ? await authenticateStaff(cloud, token) : null;
  if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
  return staff;
}

/** JSON staff routes, registered by startCloudServer only when the feature is on. */
export function signInInviteRoutes(router: Router, cloud: Cloud): void {
  router.post('/v1/admin/accounts/:accountId/remote-sign-in-invites', async (ctx) => {
    const staff = await staffFrom(cloud, ctx);
    const body = await readJson<{ authorized_by?: unknown }>(ctx.req, 10_000);
    const note = typeof body.authorized_by === 'string' ? body.authorized_by : '';
    sendJson(ctx.res, 201, await createSignInInvite(cloud, staff, ctx.params['accountId']!, note));
  });
  router.post('/v1/admin/remote-sign-in-invites/:inviteId/revoke', async (ctx) => {
    const staff = await staffFrom(cloud, ctx);
    sendJson(ctx.res, 200, await revokeSignInInvite(cloud, staff, ctx.params['inviteId']!));
  });
}
