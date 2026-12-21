import { hashPassword, randomToken, sha256Hex, verifyPassword } from '../../shared/crypto.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal, StaffRole } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { HttpError } from '../../shared/http.js';
import { assertTenantAccess, audit, notFound } from './util.js';
import {
  base32Encode,
  decryptTotpSecret,
  encryptTotpSecret,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  normalizeRecoveryInput,
  normalizeTotpInput,
  otpauthUri,
  recoveryCodeHash,
} from './totp.js';

export async function createTenant(cloud: Cloud, name: string): Promise<Row> {
  return (await cloud.db.one('INSERT INTO tenants (tenant_id, name) VALUES ($1, $2) RETURNING *', [newId('ten'), name]))!;
}

/**
 * A platform admin creates a tenant (POST /v1/admin/tenants: the CLI's setup-dealership). The row and its
 * TENANT_CREATED audit entry commit together; the details hold only the new tenant's id and name, never a secret.
 * createTenant above stays the unaudited seed step for tests and bootstrap.
 */
export async function createTenantByStaff(cloud: Cloud, staff: StaffPrincipal, name: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const row = (await tx.one('INSERT INTO tenants (tenant_id, name) VALUES ($1, $2) RETURNING *', [newId('ten'), name]))!;
    await audit(tx, {
      tenantId: row['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'TENANT_CREATED', target: row['tenant_id'],
      data: { tenant_id: row['tenant_id'], name: row['name'] },
    });
    return row;
  });
}

export async function createDealership(cloud: Cloud, tenantId: string, name: string, timezone = 'America/Chicago'): Promise<Row> {
  return (await cloud.db.one(
    'INSERT INTO dealerships (dealership_id, tenant_id, name, timezone) VALUES ($1, $2, $3, $4) RETURNING *',
    [newId('dlr'), tenantId, name, timezone],
  ))!;
}

/**
 * Refuses (409 DEALERSHIP_NAME_TAKEN) a dealership name the tenant already uses, compared without regard to case or to
 * spaces around it. Two dealerships with one name in a group cannot be told apart in a picker, and a box or a website
 * source then ends up on the wrong one. The message names the existing dealership so staff can reuse it.
 */
export async function refuseDuplicateDealershipName(db: Db, tenantId: string, name: string): Promise<void> {
  const existing = await db.one('SELECT dealership_id, name FROM dealerships WHERE tenant_id = $1 AND lower(btrim(name)) = lower(btrim($2)) ORDER BY created_at, dealership_id LIMIT 1', [
    tenantId,
    name,
  ]);
  if (existing) {
    throw new HttpError(
      409,
      'DEALERSHIP_NAME_TAKEN',
      `This dealership group already has a dealership named "${String(existing['name'])}" (${String(existing['dealership_id'])}). Use that one, or give the new dealership a different name.`,
    );
  }
}

/**
 * A staff member creates a dealership inside an existing tenant (POST /v1/admin/dealerships: the CLI's add-dealership
 * and setup-dealership). The route has checked the tenant first. The row and its DEALERSHIP_CREATED audit entry commit
 * together. createDealership above stays the unaudited seed step for tests and bootstrap.
 */
export async function createDealershipByStaff(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { tenantId: string; name: string; timezone?: string | undefined },
): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    // The tenant row is locked so two requests adding the same name at once are checked one after the other.
    await tx.one('SELECT tenant_id FROM tenants WHERE tenant_id = $1 FOR UPDATE', [input.tenantId]);
    await refuseDuplicateDealershipName(tx, input.tenantId, input.name);
    const row = (await tx.one(
      'INSERT INTO dealerships (dealership_id, tenant_id, name, timezone) VALUES ($1, $2, $3, $4) RETURNING *',
      [newId('dlr'), input.tenantId, input.name.trim(), input.timezone ?? 'America/Chicago'],
    ))!;
    await audit(tx, {
      tenantId: row['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'DEALERSHIP_CREATED', target: row['dealership_id'],
      data: { dealership_id: row['dealership_id'], name: row['name'], timezone: row['timezone'] },
    });
    return row;
  });
}

export async function createStaffUser(
  cloud: Cloud,
  input: { tenantId: string | null; email: string; role: StaffRole; password: string },
): Promise<Row> {
  return (await cloud.db.one(
    `INSERT INTO staff_users (user_id, tenant_id, email, role, password_hash) VALUES ($1, $2, $3, $4, $5)
     RETURNING user_id, tenant_id, email, role`,
    [newId('usr'), input.tenantId, input.email.toLowerCase(), input.role, hashPassword(input.password)],
  ))!;
}

export function principalForUser(user: Row): StaffPrincipal {
  return { kind: 'staff', userId: user['user_id'], tenantId: user['tenant_id'] ?? null, role: user['role'] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Staff sign-in with limits (task dsh-1a, D45: the dashboard goes public).
//  - Per email: staffLoginMaxFailures failures inside staffLoginWindowSeconds lock the email for staffLockoutSeconds.
//    While locked, even the right password is refused. Unknown emails count and lock exactly like known ones.
//  - Per client address: a token bucket (staffLoginAddressBurst attempts, one more every staffLoginAddressRefillSeconds).
//  - No account enumeration: an unknown email, a wrong password and a switched-off user give the same answer, and an
//    unknown email runs scrypt against a throwaway hash so it takes about as long as a wrong password.
//  - Audit: STAFF_LOGIN_FAILED (every failure), STAFF_LOCKED (the failure that locks the email), STAFF_LOGIN_THROTTLED
//    (the first refused attempt of an address's dry spell). Entries hold a masked email and a short hash, never the
//    email itself and never a password.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * How far a staff session has got (dsh-1b). Only FULL opens the dashboard and the admin API (authenticateStaff):
 *  - CODE: the password was right and the user has 2FA on; the session opens only the code page until the code is given;
 *  - PASSWORD: a one-time password must be changed (dsh-1a) before anything else;
 *  - ENROL: META_LISTER_STAFF_2FA=required and the user has no 2FA yet; the session opens only the enrolment page.
 * The stage is worked out on every request, so switching the setting to required holds existing sessions too.
 */
export type StaffSessionStage = 'CODE' | 'PASSWORD' | 'ENROL' | 'FULL';

function sessionStage(cloud: Cloud, input: { needsCode: boolean; mustChangePassword: boolean; twoFactorOn: boolean }): StaffSessionStage {
  if (input.needsCode) return 'CODE';
  if (input.mustChangePassword) return 'PASSWORD';
  if (cloud.config.staffTwoFactor === 'required' && !input.twoFactorOn) return 'ENROL';
  return 'FULL';
}

export type StaffLoginResult =
  | { ok: true; token: string; expires_at: string; principal: StaffPrincipal; mustChangePassword: boolean; stage: StaffSessionStage }
  | { ok: false; reason: 'WRONG' | 'LOCKED' | 'THROTTLED' };

let throwawayHash: string | null = null;
/** A scrypt hash of a random value nobody knows, so an unknown email costs one scrypt run like a known one. */
function throwawayPasswordHash(): string {
  throwawayHash ??= hashPassword(randomToken());
  return throwawayHash;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function emailKey(normalized: string): string {
  return sha256Hex(`staff-email:${normalized}`);
}

/** "a***@example.com": enough to recognise an address in the audit log, not enough to read it back. */
export function maskEmail(email: string): string {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf('@');
  const local = at >= 0 ? normalized.slice(0, at) : normalized;
  return `${local.slice(0, 1)}***${at >= 0 ? normalized.slice(at) : ''}`;
}

function loginAuditData(normalized: string, address: string | null, extra: Record<string, unknown> = {}) {
  return { email_masked: maskEmail(normalized), email_hash: emailKey(normalized).slice(0, 16), address, ...extra };
}

/**
 * Loopback is this machine: a reverse proxy on the same host (Caddy) when META_LISTER_TRUST_PROXY is off, or a local
 * tool. Throttling it would throttle every client behind the proxy together, so it has no bucket; the per-email limit
 * still applies.
 */
export function isLoopback(address: string): boolean {
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);
}

/** Takes one attempt from the address's bucket. false: the bucket is empty, refuse without looking at the email. */
async function takeAddressToken(cloud: Cloud, address: string): Promise<boolean> {
  const burst = cloud.config.staffLoginAddressBurst;
  const refill = cloud.config.staffLoginAddressRefillSeconds;
  return cloud.db.tx(async (tx) => {
    // A bucket untouched for burst * refill seconds is full again, so its row can go.
    await tx.query('DELETE FROM staff_login_buckets WHERE updated_at < now() - make_interval(secs => $1)', [burst * refill]);
    await tx.query('INSERT INTO staff_login_buckets (address, tokens) VALUES ($1, $2) ON CONFLICT (address) DO NOTHING', [address, burst]);
    const row = (await tx.one(
      `SELECT throttled, LEAST($2::float8, tokens + EXTRACT(EPOCH FROM (now() - updated_at))::float8 / $3::float8) AS available
       FROM staff_login_buckets WHERE address = $1 FOR UPDATE`,
      [address, burst, refill],
    ))!;
    const available = Number(row['available']);
    const allowed = available >= 1;
    await tx.query('UPDATE staff_login_buckets SET tokens = $2, throttled = $3, updated_at = now() WHERE address = $1', [
      address,
      allowed ? available - 1 : available,
      !allowed,
    ]);
    if (!allowed && !row['throttled']) {
      await audit(tx, {
        tenantId: null, actorType: 'staff_login', actorId: null, action: 'STAFF_LOGIN_THROTTLED',
        data: { address, burst, refill_seconds: refill },
      });
    }
    return allowed;
  });
}

async function emailLocked(db: Db, key: string): Promise<boolean> {
  return Boolean(await db.one('SELECT 1 FROM staff_login_locks WHERE email_hash = $1 AND locked_until > now()', [key]));
}

function loginAuditBase(user: Row | undefined) {
  return {
    tenantId: (user?.['tenant_id'] as string | null | undefined) ?? null,
    actorType: 'staff_login',
    actorId: null,
    ...(user ? { target: String(user['user_id']) } : {}),
  };
}

/** Counts one failure for the email (known or not) and locks it when the limit is reached. Audited. */
async function recordLoginFailure(
  cloud: Cloud,
  input: { normalized: string; user: Row | undefined; address: string | null; reason: string },
): Promise<void> {
  await countFailure(cloud, {
    key: emailKey(input.normalized),
    base: loginAuditBase(input.user),
    actions: { failed: 'STAFF_LOGIN_FAILED', locked: 'STAFF_LOCKED' },
    data: (extra) => loginAuditData(input.normalized, input.address, extra),
    reason: input.reason,
  });
}

/**
 * One failure under a limit key (an email's sign-in, or a user's code step), in dsh-1a's tables and thresholds: the
 * failure that reaches staffLoginMaxFailures inside the window locks the key for staffLockoutSeconds. true: it locked.
 */
async function countFailure(
  cloud: Cloud,
  input: {
    key: string;
    base: ReturnType<typeof loginAuditBase>;
    actions: { failed: string; locked: string };
    data: (extra: Record<string, unknown>) => Record<string, unknown>;
    reason: string;
  },
): Promise<boolean> {
  const { key } = input;
  const { staffLoginMaxFailures: max, staffLoginWindowSeconds: window, staffLockoutSeconds: lockSeconds } = cloud.config;
  return cloud.db.tx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    await tx.query('DELETE FROM staff_login_failures WHERE failed_at < now() - make_interval(secs => $1)', [window]);
    await tx.query('INSERT INTO staff_login_failures (email_hash) VALUES ($1)', [key]);
    const counted = (await tx.one(
      'SELECT count(*)::int AS n FROM staff_login_failures WHERE email_hash = $1 AND failed_at > now() - make_interval(secs => $2)',
      [key, window],
    ))!;
    const failures = Number(counted['n']);
    await audit(tx, { ...input.base, action: input.actions.failed, data: input.data({ reason: input.reason, failures }) });
    if (failures < max) return false;
    await tx.query(
      `INSERT INTO staff_login_locks (email_hash, locked_until) VALUES ($1, now() + make_interval(secs => $2))
       ON CONFLICT (email_hash) DO UPDATE SET locked_at = now(), locked_until = EXCLUDED.locked_until`,
      [key, lockSeconds],
    );
    // A fresh count starts after the lock ends.
    await tx.query('DELETE FROM staff_login_failures WHERE email_hash = $1', [key]);
    await audit(tx, { ...input.base, action: input.actions.locked, data: input.data({ failures, lock_seconds: lockSeconds }) });
    return true;
  });
}

async function issueStaffToken(cloud: Cloud, user: Row, needsCode = false): Promise<{ token: string; expires_at: string }> {
  const token = randomToken();
  const row = await cloud.db.one(
    `INSERT INTO staff_tokens (token_hash, user_id, expires_at, needs_code) VALUES ($1, $2, now() + make_interval(secs => $3), $4)
     RETURNING expires_at`,
    [sha256Hex(token), user['user_id'], cloud.config.staffTokenTtlSeconds, needsCode],
  );
  return { token, expires_at: new Date(row!['expires_at']).toISOString() };
}

/**
 * One sign-in attempt with the limits. address is the client address (session.ts clientAddress); null or loopback
 * skips only the address bucket (seeding, tests, an untrusted proxy), never the per-email limit. A user who must
 * change a one-time password still gets a token: it opens only the password page (staffSessionState), and
 * authenticateStaff refuses it.
 */
export async function attemptStaffLogin(
  cloud: Cloud,
  input: { email: string; password: string; address: string | null },
): Promise<StaffLoginResult> {
  if (input.address !== null && !isLoopback(input.address) && !(await takeAddressToken(cloud, input.address))) {
    return { ok: false, reason: 'THROTTLED' };
  }
  const normalized = normalizeEmail(input.email);
  const user = await cloud.db.one('SELECT * FROM staff_users WHERE email = $1', [normalized]);
  if (await emailLocked(cloud.db, emailKey(normalized))) {
    await audit(cloud.db, { ...loginAuditBase(user), action: 'STAFF_LOGIN_FAILED', data: loginAuditData(normalized, input.address, { reason: 'LOCKED' }) });
    return { ok: false, reason: 'LOCKED' };
  }
  const passwordOk = verifyPassword(input.password, user ? String(user['password_hash']) : throwawayPasswordHash());
  if (user && passwordOk && user['status'] === 'ACTIVE') {
    await cloud.db.query('DELETE FROM staff_login_failures WHERE email_hash = $1', [emailKey(normalized)]);
    await cloud.db.query('UPDATE staff_users SET last_sign_in_at = now() WHERE user_id = $1', [user['user_id']]);
    // 2FA on (dsh-1b): the token opens only the code page until verifySecondFactor accepts a code.
    const twoFactorOn = user['totp_enabled_at'] !== null && user['totp_enabled_at'] !== undefined;
    const mustChangePassword = Boolean(user['must_change_password']);
    const issued = await issueStaffToken(cloud, user, twoFactorOn);
    const stage = sessionStage(cloud, { needsCode: twoFactorOn, mustChangePassword, twoFactorOn });
    return { ok: true, ...issued, principal: principalForUser(user), mustChangePassword, stage };
  }
  const reason = !user ? 'UNKNOWN_EMAIL' : !passwordOk ? 'WRONG_PASSWORD' : 'SWITCHED_OFF';
  await recordLoginFailure(cloud, { normalized, user, address: input.address, reason });
  return { ok: false, reason: 'WRONG' };
}

/** The earlier call shape: null for any refusal or a pending one-time password. Per-email limit, no address bucket. */
export async function staffLogin(
  cloud: Cloud,
  email: string,
  password: string,
): Promise<{ token: string; expires_at: string; principal: StaffPrincipal } | null> {
  const result = await attemptStaffLogin(cloud, { email, password, address: null });
  return result.ok ? { token: result.token, expires_at: result.expires_at, principal: result.principal } : null;
}

export interface StaffSessionState {
  principal: StaffPrincipal;
  mustChangePassword: boolean;
  email: string;
  stage: StaffSessionStage;
  twoFactorOn: boolean;
}

/** A staff token's user, for switched-on users only, with the one-time password flag and the session's stage. */
export async function staffSessionState(cloud: Cloud, token: string): Promise<StaffSessionState | null> {
  const user = await cloud.db.one(
    `SELECT u.user_id, u.tenant_id, u.role, u.email, u.must_change_password, u.totp_enabled_at, t.needs_code
     FROM staff_tokens t JOIN staff_users u ON u.user_id = t.user_id
     WHERE t.token_hash = $1 AND t.expires_at > now() AND u.status = 'ACTIVE'`,
    [sha256Hex(token)],
  );
  if (!user) return null;
  const mustChangePassword = Boolean(user['must_change_password']);
  const twoFactorOn = user['totp_enabled_at'] !== null;
  const stage = sessionStage(cloud, { needsCode: Boolean(user['needs_code']), mustChangePassword, twoFactorOn });
  return { principal: principalForUser(user), mustChangePassword, email: String(user['email']), stage, twoFactorOn };
}

/**
 * Every staff surface (dashboard, admin API, live view): only a FULL session passes. A switched-off user, a pending
 * one-time password, a session still owing its 2FA code, and (when 2FA is required) a user not yet enrolled are refused.
 */
export async function authenticateStaff(cloud: Cloud, token: string): Promise<StaffPrincipal | null> {
  const state = await staffSessionState(cloud, token);
  return state && state.stage === 'FULL' ? state.principal : null;
}

export async function endStaffToken(cloud: Cloud, token: string): Promise<void> {
  await cloud.db.query('DELETE FROM staff_tokens WHERE token_hash = $1', [sha256Hex(token)]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Staff users (the Staff page, /admin/staff). A platform admin manages every tenant's staff; a tenant admin manages
// the tenant admins and operators of their own tenant; operators manage nobody. Nobody switches off, resets or changes
// the role of themselves, and nobody gives a role above their own. Every change is audited; a one-time password is
// returned to the caller once and never stored or audited in plain text.
// ---------------------------------------------------------------------------------------------------------------------

export const STAFF_ROLES: readonly StaffRole[] = ['platform_admin', 'tenant_admin', 'operator'];
const ROLE_RANK: Record<StaffRole, number> = { operator: 1, tenant_admin: 2, platform_admin: 3 };
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

export function canManageStaff(staff: StaffPrincipal): boolean {
  return staff.role === 'platform_admin' || staff.role === 'tenant_admin';
}

/** Roles this staff member may give (never above their own; nothing for an operator). */
export function grantableRoles(staff: StaffPrincipal): StaffRole[] {
  return canManageStaff(staff) ? STAFF_ROLES.filter((r) => ROLE_RANK[r] <= ROLE_RANK[staff.role]) : [];
}

function oneTimePassword(): string {
  return randomToken(15); // 20 base64url characters, about 120 bits
}

function assertAdmin(staff: StaffPrincipal): void {
  if (!canManageStaff(staff)) throw new HttpError(403, 'ADMIN_ONLY');
}

function assertGrantable(staff: StaffPrincipal, role: string): asserts role is StaffRole {
  if (!(STAFF_ROLES as readonly string[]).includes(role)) throw new HttpError(400, 'INVALID_INPUT', 'Pick a role from the list.');
  if (ROLE_RANK[role as StaffRole] > ROLE_RANK[staff.role]) throw new HttpError(403, 'ROLE_TOO_HIGH');
}

/** The target user, or 404 when it is outside what this admin manages (another tenant, or a platform admin). */
async function managedUser(db: Db, staff: StaffPrincipal, userId: string): Promise<Row> {
  assertAdmin(staff);
  const user = await db.one('SELECT user_id, tenant_id, email, role, status FROM staff_users WHERE user_id = $1', [userId]);
  if (!user) throw notFound();
  if (staff.role !== 'platform_admin') {
    if (user['role'] === 'platform_admin' || user['tenant_id'] === null) throw notFound();
    assertTenantAccess(staff, String(user['tenant_id']));
  }
  return user;
}

function notYourself(staff: StaffPrincipal, user: Row): void {
  if (user['user_id'] === staff.userId) throw new HttpError(403, 'NOT_YOURSELF');
}

export async function listStaffUsers(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  assertAdmin(staff);
  return cloud.db.query(
    `SELECT u.user_id, u.tenant_id, t.name AS tenant_name, u.email, u.role, u.status, u.must_change_password, u.last_sign_in_at, u.created_at,
       u.totp_enabled_at
     FROM staff_users u LEFT JOIN tenants t ON t.tenant_id = u.tenant_id
     WHERE ($1::text IS NULL OR (u.tenant_id = $1 AND u.role <> 'platform_admin'))
     ORDER BY t.name NULLS FIRST, u.email`,
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  );
}

const EMAIL_PATTERN = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

/** Adds a staff user with a server-made one-time password that must be changed at first sign-in. */
export async function addStaffUser(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { email: string; role: string; tenantId: string | null },
): Promise<{ user: Row; oneTimePassword: string }> {
  assertAdmin(staff);
  assertGrantable(staff, input.role);
  const role: StaffRole = input.role;
  const email = normalizeEmail(input.email);
  if (!EMAIL_PATTERN.test(email) || email.length > 200) throw new HttpError(400, 'INVALID_INPUT', 'Type a valid email address.');
  let tenantId: string | null;
  if (role === 'platform_admin') tenantId = null;
  else if (staff.role === 'platform_admin') {
    if (!input.tenantId) throw new HttpError(400, 'INVALID_INPUT', 'Pick the dealership group (tenant) of the new user.');
    tenantId = input.tenantId;
  } else {
    tenantId = input.tenantId || staff.tenantId;
    if (!tenantId) throw notFound();
    assertTenantAccess(staff, tenantId);
  }
  const password = oneTimePassword();
  const passwordHash = hashPassword(password);
  return cloud.db.tx(async (tx) => {
    if (tenantId !== null && !(await tx.one('SELECT 1 FROM tenants WHERE tenant_id = $1', [tenantId]))) throw notFound();
    if (await tx.one('SELECT 1 FROM staff_users WHERE email = $1', [email])) throw new HttpError(409, 'EMAIL_TAKEN', 'A staff user with that email already exists.');
    const user = (await tx.one(
      `INSERT INTO staff_users (user_id, tenant_id, email, role, password_hash, must_change_password) VALUES ($1, $2, $3, $4, $5, true)
       RETURNING user_id, tenant_id, email, role, status`,
      [newId('usr'), tenantId, email, role, passwordHash],
    ))!;
    await audit(tx, {
      tenantId, actorType: 'staff', actorId: staff.userId, action: 'STAFF_USER_CREATED', target: String(user['user_id']),
      data: { user_id: user['user_id'], email, role },
    });
    return { user, oneTimePassword: password };
  });
}

/** A new one-time password (shown once); the user's sessions end and their sign-in lock is lifted. */
export async function resetStaffPassword(cloud: Cloud, staff: StaffPrincipal, userId: string): Promise<{ user: Row; oneTimePassword: string }> {
  const password = oneTimePassword();
  const passwordHash = hashPassword(password);
  return cloud.db.tx(async (tx) => {
    const user = await managedUser(tx, staff, userId);
    notYourself(staff, user);
    const key = emailKey(normalizeEmail(String(user['email'])));
    await tx.query('UPDATE staff_users SET password_hash = $2, must_change_password = true, password_changed_at = now() WHERE user_id = $1', [userId, passwordHash]);
    await tx.query('DELETE FROM staff_tokens WHERE user_id = $1', [userId]);
    await tx.query('DELETE FROM staff_login_locks WHERE email_hash = $1', [key]);
    await tx.query('DELETE FROM staff_login_failures WHERE email_hash = $1', [key]);
    await audit(tx, {
      tenantId: user['tenant_id'] ?? null, actorType: 'staff', actorId: staff.userId, action: 'STAFF_PASSWORD_RESET', target: userId,
      data: { user_id: userId },
    });
    return { user, oneTimePassword: password };
  });
}

/** Switch a user off or on. Either way their sessions end. */
export async function setStaffStatus(cloud: Cloud, staff: StaffPrincipal, userId: string, status: 'ACTIVE' | 'DISABLED'): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const user = await managedUser(tx, staff, userId);
    notYourself(staff, user);
    await tx.query('UPDATE staff_users SET status = $2 WHERE user_id = $1', [userId, status]);
    await tx.query('DELETE FROM staff_tokens WHERE user_id = $1', [userId]);
    await audit(tx, {
      tenantId: user['tenant_id'] ?? null, actorType: 'staff', actorId: staff.userId,
      action: status === 'DISABLED' ? 'STAFF_DISABLED' : 'STAFF_ENABLED', target: userId,
      data: { user_id: userId, before: user['status'], after: status },
    });
    return { ...user, status };
  });
}

/** Change another user's role, never above your own; a platform admin and a tenant user stay what they are. */
export async function changeStaffRole(cloud: Cloud, staff: StaffPrincipal, userId: string, role: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const user = await managedUser(tx, staff, userId);
    notYourself(staff, user);
    assertGrantable(staff, role);
    if ((role === 'platform_admin') !== (user['role'] === 'platform_admin')) {
      throw new HttpError(400, 'INVALID_INPUT', 'A Dreidas admin cannot become a dealership user or the other way round. Add a new user instead.');
    }
    await tx.query('UPDATE staff_users SET role = $2 WHERE user_id = $1', [userId, role]);
    await audit(tx, {
      tenantId: user['tenant_id'] ?? null, actorType: 'staff', actorId: staff.userId, action: 'STAFF_ROLE_CHANGED', target: userId,
      data: { user_id: userId, before: user['role'], after: role },
    });
    return { ...user, role };
  });
}

/** Problems with a new password, in plain words; null when it is fine. */
export function newPasswordProblem(input: { current: string; password: string; confirm: string }): string | null {
  if (input.password.length < MIN_PASSWORD_LENGTH) return `The new password must have at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (input.password.length > MAX_PASSWORD_LENGTH) return `The new password must have at most ${MAX_PASSWORD_LENGTH} characters.`;
  if (input.password !== input.confirm) return 'The two new passwords are not the same.';
  if (input.password === input.current) return 'The new password must be different from the current one.';
  return null;
}

/**
 * A user changes their own password (also the first sign-in after a one-time password). The current password is
 * checked against the sign-in limits: a wrong one counts as a failure, and a locked email cannot change it. Every
 * other session of the user ends; this one stays.
 */
export async function changeOwnPassword(
  cloud: Cloud,
  input: { userId: string; sessionToken: string; current: string; password: string; confirm: string; address: string | null },
): Promise<{ ok: true } | { ok: false; problem: string }> {
  const user = await cloud.db.one("SELECT * FROM staff_users WHERE user_id = $1 AND status = 'ACTIVE'", [input.userId]);
  if (!user) throw notFound();
  const problem = newPasswordProblem(input);
  if (problem) return { ok: false, problem };
  const normalized = normalizeEmail(String(user['email']));
  if (await emailLocked(cloud.db, emailKey(normalized))) return { ok: false, problem: 'Too many wrong passwords. Wait 15 minutes and try again.' };
  if (!verifyPassword(input.current, String(user['password_hash']))) {
    await recordLoginFailure(cloud, { normalized, user, address: input.address, reason: 'WRONG_CURRENT_PASSWORD' });
    return { ok: false, problem: 'The current password is not right.' };
  }
  const passwordHash = hashPassword(input.password);
  await cloud.db.tx(async (tx) => {
    await tx.query('UPDATE staff_users SET password_hash = $2, must_change_password = false, password_changed_at = now() WHERE user_id = $1', [
      input.userId,
      passwordHash,
    ]);
    await tx.query('DELETE FROM staff_tokens WHERE user_id = $1 AND token_hash <> $2', [input.userId, sha256Hex(input.sessionToken)]);
    await tx.query('DELETE FROM staff_login_failures WHERE email_hash = $1', [emailKey(normalized)]);
    await audit(tx, {
      tenantId: user['tenant_id'] ?? null, actorType: 'staff', actorId: input.userId, action: 'STAFF_PASSWORD_CHANGED', target: input.userId,
      data: { user_id: input.userId, was_one_time: Boolean(user['must_change_password']) },
    });
  });
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// The second sign-in step (task dsh-1b, D45: the dashboard goes public). TOTP from an authenticator app (RFC 6238:
// SHA-1, 30 s, 6 digits, one step of drift either way) or one of 10 single-use recovery codes.
//  - The key is stored only encrypted (totp.ts: AES-256-GCM, key from the cloud's signing key via HKDF, bound to the
//    user). It is shown on the enrolment page while enrolment is pending, and never again after it is confirmed. It is
//    never logged and never audited; neither are the codes or the recovery codes (those are stored only as an HMAC).
//  - A code is never accepted twice: totp_last_step moves forward in one conditional UPDATE, so two sign-ins racing
//    with the same code cannot both pass; a recovery code is spent the same way (used_at IS NULL).
//  - The code step has its own attempt limit with dsh-1a's tables and thresholds, keyed by the user (not the email), so
//    a right password does not reset it and wrong codes do not lock the password step. While it is locked even a right
//    code is refused, and the half session ends.
//  - Audit: STAFF_2FA_ENROLLED, STAFF_2FA_PASSED (method, recovery codes left), STAFF_2FA_FAILED, STAFF_2FA_LOCKED,
//    STAFF_2FA_RESET (by an admin from the Staff page: ends the user's sessions).
// ---------------------------------------------------------------------------------------------------------------------

export const TWO_FACTOR_ISSUER = 'Meta Lister';

function twoFactorKey(userId: string): string {
  return sha256Hex(`staff-2fa:${userId}`);
}

function rootSecret(cloud: Cloud): string {
  return cloud.config.signingKey.privateKeyPem;
}

/** Whether the user has 2FA on and how many recovery codes are still unused. */
export async function twoFactorStatus(cloud: Cloud, userId: string): Promise<{ on: boolean; recoveryCodesLeft: number }> {
  const row = await cloud.db.one(
    `SELECT u.totp_enabled_at, (SELECT count(*)::int FROM staff_recovery_codes r WHERE r.user_id = u.user_id AND r.used_at IS NULL) AS left_codes
     FROM staff_users u WHERE u.user_id = $1`,
    [userId],
  );
  return { on: Boolean(row && row['totp_enabled_at'] !== null), recoveryCodesLeft: Number(row?.['left_codes'] ?? 0) };
}

/**
 * The key to show on the enrolment page, for a user without 2FA: the pending key when there is one (reloading the page
 * shows the same QR code), else a new one stored encrypted. null when 2FA is already on (the key is never shown again).
 */
export async function startTwoFactorEnrolment(cloud: Cloud, userId: string): Promise<{ secretBase32: string; uri: string } | null> {
  return cloud.db.tx(async (tx) => {
    const user = await tx.one("SELECT email, totp_secret_enc, totp_enabled_at FROM staff_users WHERE user_id = $1 AND status = 'ACTIVE' FOR UPDATE", [userId]);
    if (!user) throw notFound();
    if (user['totp_enabled_at'] !== null) return null;
    let secret: Buffer | null = null;
    if (typeof user['totp_secret_enc'] === 'string') {
      try {
        secret = decryptTotpSecret(rootSecret(cloud), userId, user['totp_secret_enc']);
      } catch {
        secret = null; // the signing key changed since: start again with a new key
      }
    }
    if (!secret) {
      secret = newTotpSecret();
      await tx.query('UPDATE staff_users SET totp_secret_enc = $2 WHERE user_id = $1', [userId, encryptTotpSecret(rootSecret(cloud), userId, secret)]);
    }
    const secretBase32 = base32Encode(secret);
    return { secretBase32, uri: otpauthUri({ secretBase32, account: String(user['email']), issuer: TWO_FACTOR_ISSUER }) };
  });
}

/**
 * Confirms enrolment with one valid code from the app: 2FA goes on, 10 recovery codes are made (returned once, stored
 * hashed), the code's step counts as used, and the user's other sessions end.
 */
export async function confirmTwoFactorEnrolment(
  cloud: Cloud,
  input: { userId: string; sessionToken: string; code: string },
): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; problem: string }> {
  return cloud.db.tx(async (tx) => {
    const user = await tx.one(
      "SELECT tenant_id, totp_secret_enc, totp_enabled_at FROM staff_users WHERE user_id = $1 AND status = 'ACTIVE' FOR UPDATE",
      [input.userId],
    );
    if (!user) throw notFound();
    if (user['totp_enabled_at'] !== null) return { ok: false as const, problem: 'Two-step sign-in is already on.' };
    if (typeof user['totp_secret_enc'] !== 'string') return { ok: false as const, problem: 'Open this page again to get a key.' };
    let step: number | null;
    try {
      step = matchTotp(decryptTotpSecret(rootSecret(cloud), input.userId, user['totp_secret_enc']), input.code, Date.now(), null);
    } catch {
      return { ok: false as const, problem: 'Open this page again to get a new key.' };
    }
    if (step === null) {
      return { ok: false as const, problem: 'The code is not right. Check the time on your phone and type the 6 digits the app shows now.' };
    }
    const codes = newRecoveryCodes();
    await tx.query('UPDATE staff_users SET totp_enabled_at = now(), totp_last_step = $2 WHERE user_id = $1', [input.userId, step]);
    await tx.query('DELETE FROM staff_recovery_codes WHERE user_id = $1', [input.userId]);
    for (const code of codes) {
      await tx.query('INSERT INTO staff_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [input.userId, recoveryCodeHash(rootSecret(cloud), input.userId, code)]);
    }
    await tx.query('DELETE FROM staff_tokens WHERE user_id = $1 AND token_hash <> $2', [input.userId, sha256Hex(input.sessionToken)]);
    await audit(tx, {
      tenantId: user['tenant_id'] ?? null, actorType: 'staff', actorId: input.userId, action: 'STAFF_2FA_ENROLLED', target: input.userId,
      data: { user_id: input.userId, recovery_codes: codes.length },
    });
    return { ok: true as const, recoveryCodes: codes };
  });
}

export type SecondFactorResult = { ok: true } | { ok: false; reason: 'WRONG' | 'LOCKED' | 'THROTTLED' | 'NO_SESSION' };

/**
 * The code step for a session at stage CODE: a TOTP code (six digits) or a recovery code. On success the session is
 * FULL. The address bucket is dsh-1a's (shared with the password step); the failure count and lock are the user's own.
 */
export async function verifySecondFactor(
  cloud: Cloud,
  input: { sessionToken: string; code: string; address: string | null },
): Promise<SecondFactorResult> {
  if (input.address !== null && !isLoopback(input.address) && !(await takeAddressToken(cloud, input.address))) {
    return { ok: false, reason: 'THROTTLED' };
  }
  const tokenHash = sha256Hex(input.sessionToken);
  const user = await cloud.db.one(
    `SELECT u.user_id, u.tenant_id, u.totp_secret_enc, u.totp_last_step FROM staff_tokens t JOIN staff_users u ON u.user_id = t.user_id
     WHERE t.token_hash = $1 AND t.expires_at > now() AND t.needs_code AND u.status = 'ACTIVE' AND u.totp_enabled_at IS NOT NULL`,
    [tokenHash],
  );
  if (!user) return { ok: false, reason: 'NO_SESSION' };
  const userId = String(user['user_id']);
  const key = twoFactorKey(userId);
  const base = { tenantId: (user['tenant_id'] as string | null) ?? null, actorType: 'staff_login', actorId: null, target: userId };
  const auditData = (extra: Record<string, unknown>) => ({ user_id: userId, address: input.address, ...extra });
  if (await emailLocked(cloud.db, key)) {
    await audit(cloud.db, { ...base, action: 'STAFF_2FA_FAILED', data: auditData({ reason: 'LOCKED' }) });
    await endStaffToken(cloud, input.sessionToken);
    return { ok: false, reason: 'LOCKED' };
  }

  let method: 'totp' | 'recovery_code' | null = null;
  if (normalizeTotpInput(input.code)) {
    let step: number | null;
    try {
      const lastStep = user['totp_last_step'] === null ? null : Number(user['totp_last_step']);
      step = matchTotp(decryptTotpSecret(rootSecret(cloud), userId, String(user['totp_secret_enc'])), input.code, Date.now(), lastStep);
    } catch {
      step = null; // a key the cloud can no longer read: only a recovery code or an admin reset helps
    }
    if (step !== null) {
      const moved = await cloud.db.one(
        'UPDATE staff_users SET totp_last_step = $2 WHERE user_id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING user_id',
        [userId, step],
      );
      if (moved) method = 'totp';
    }
  } else if (normalizeRecoveryInput(input.code)) {
    const spent = await cloud.db.one(
      'UPDATE staff_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING user_id',
      [userId, recoveryCodeHash(rootSecret(cloud), userId, input.code)],
    );
    if (spent) method = 'recovery_code';
  }

  if (!method) {
    const reason = normalizeTotpInput(input.code) ? 'WRONG_CODE' : normalizeRecoveryInput(input.code) ? 'WRONG_RECOVERY_CODE' : 'NOT_A_CODE';
    const locked = await countFailure(cloud, { key, base, actions: { failed: 'STAFF_2FA_FAILED', locked: 'STAFF_2FA_LOCKED' }, data: auditData, reason });
    if (locked) {
      await endStaffToken(cloud, input.sessionToken);
      return { ok: false, reason: 'LOCKED' };
    }
    return { ok: false, reason: 'WRONG' };
  }

  await cloud.db.tx(async (tx) => {
    await tx.query('UPDATE staff_tokens SET needs_code = false WHERE token_hash = $1', [tokenHash]);
    await tx.query('DELETE FROM staff_login_failures WHERE email_hash = $1', [key]);
    const left = (await tx.one('SELECT count(*)::int AS n FROM staff_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId]))!;
    await audit(tx, { ...base, action: 'STAFF_2FA_PASSED', data: auditData({ method, recovery_codes_left: Number(left['n']) }) });
  });
  return { ok: true };
}

/**
 * An admin switches a user's 2FA off from the Staff page (lost phone and recovery codes): the key, the last step and
 * the recovery codes go, the user's sessions end, and their code-step lock is cleared. Same reach as the other Staff
 * actions (managedUser), never on yourself. Audited. With META_LISTER_STAFF_2FA=required the user enrols again at
 * their next sign-in.
 */
export async function resetStaffTwoFactor(cloud: Cloud, staff: StaffPrincipal, userId: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const user = await managedUser(tx, staff, userId);
    notYourself(staff, user);
    const before = await tx.one('SELECT totp_enabled_at FROM staff_users WHERE user_id = $1', [userId]);
    await tx.query('UPDATE staff_users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE user_id = $1', [userId]);
    await tx.query('DELETE FROM staff_recovery_codes WHERE user_id = $1', [userId]);
    await tx.query('DELETE FROM staff_tokens WHERE user_id = $1', [userId]);
    await tx.query('DELETE FROM staff_login_locks WHERE email_hash = $1', [twoFactorKey(userId)]);
    await tx.query('DELETE FROM staff_login_failures WHERE email_hash = $1', [twoFactorKey(userId)]);
    await audit(tx, {
      tenantId: user['tenant_id'] ?? null, actorType: 'staff', actorId: staff.userId, action: 'STAFF_2FA_RESET', target: userId,
      data: { user_id: userId, was_on: Boolean(before && before['totp_enabled_at'] !== null) },
    });
    return user;
  });
}

/** The dealership for an admin of its tenant (or a Dreidas admin); 404 when it does not exist or belongs to another tenant. */
async function dealershipForAdmin(db: Db, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  if (staff.role !== 'platform_admin' && staff.role !== 'tenant_admin') throw new HttpError(403, 'ADMIN_ONLY');
  const row = await db.one('SELECT * FROM dealerships WHERE dealership_id = $1 FOR UPDATE', [dealershipId]);
  if (!row) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, String(row['tenant_id']));
  return row;
}

/** Renames a dealership (admins only). Refuses a name its group already uses; audited DEALERSHIP_RENAMED (from, to). */
export async function renameDealership(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, name: string): Promise<Row> {
  const wanted = name.trim();
  if (wanted.length < 1 || wanted.length > 120) throw new HttpError(400, 'INVALID_INPUT', 'Give the dealership a name of 1 to 120 characters.');
  return cloud.db.tx(async (tx) => {
    const row = await dealershipForAdmin(tx, staff, dealershipId);
    if (String(row['name']) === wanted) return row;
    await tx.one('SELECT tenant_id FROM tenants WHERE tenant_id = $1 FOR UPDATE', [row['tenant_id']]);
    const other = await tx.one(
      'SELECT dealership_id, name FROM dealerships WHERE tenant_id = $1 AND dealership_id <> $2 AND lower(btrim(name)) = lower(btrim($3)) LIMIT 1',
      [row['tenant_id'], dealershipId, wanted],
    );
    if (other) throw new HttpError(409, 'DEALERSHIP_NAME_TAKEN', `This dealership group already has a dealership named "${String(other['name'])}". Choose a different name.`);
    const updated = (await tx.one('UPDATE dealerships SET name = $2 WHERE dealership_id = $1 RETURNING *', [dealershipId, wanted]))!;
    await audit(tx, {
      tenantId: row['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'DEALERSHIP_RENAMED', target: dealershipId,
      data: { from: row['name'], to: wanted },
    });
    return updated;
  });
}

/**
 * Hides a dealership from the dashboard's lists, or shows it again (admins only). Nothing else changes: its boxes,
 * accounts and jobs keep working and its pages still open by their address. Audited DEALERSHIP_HIDDEN / DEALERSHIP_SHOWN.
 */
export async function setDealershipHidden(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, hidden: boolean): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const row = await dealershipForAdmin(tx, staff, dealershipId);
    if (Boolean(row['hidden_at']) === hidden) return row;
    const updated = (await tx.one(`UPDATE dealerships SET hidden_at = ${hidden ? 'now()' : 'NULL'} WHERE dealership_id = $1 RETURNING *`, [dealershipId]))!;
    await audit(tx, {
      tenantId: row['tenant_id'], actorType: 'staff', actorId: staff.userId, action: hidden ? 'DEALERSHIP_HIDDEN' : 'DEALERSHIP_SHOWN', target: dealershipId,
      data: { name: row['name'] },
    });
    return updated;
  });
}
