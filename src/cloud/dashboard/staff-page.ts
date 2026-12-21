import type { ServerResponse } from 'node:http';
import { HttpError, redirect, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import {
  addStaffUser,
  canManageStaff,
  changeOwnPassword,
  changeStaffRole,
  grantableRoles,
  listStaffUsers,
  MIN_PASSWORD_LENGTH,
  resetStaffPassword,
  resetStaffTwoFactor,
  setStaffStatus,
} from '../services/tenancy.js';
import { formText, readDashboardForm, sendError, type DashboardKit, type DashboardSession } from './kit.js';
import { adminPath, badge, csrfField, esc, fmtTime, renderPage, renderPublicPage, sendPage, showPage, table } from './layout.js';
import {
  assertCsrf,
  clientAddress,
  csrfToken,
  passwordSessionFromRequest,
  PASSWORD_PATH,
  stagePath,
  TWO_FACTOR_PATH,
  type AnyStaffSession,
} from './session.js';
import { ROLE_WORDS, wordFor } from './words.js';

/*
 * The Staff page (task dsh-1a, D45: the dashboard goes public) and the password page.
 *  - /admin/staff: a Dreidas admin (platform_admin) manages the staff of every tenant; a tenant admin manages the admins
 *    and operators of their own tenant; an operator gets 403. Add a user (server-made one-time password, shown once on
 *    the answer page and never again), reset a password (same pattern, the user's sessions end), switch a user off or
 *    on (sessions end), change a role (never your own, never above your own). The rules live in services/tenancy.ts;
 *    this file only renders and translates refusals into plain words. Every change is a CSRF-checked POST and audited.
 *  - /admin/password: every user changes their own password here. A user signed in with a one-time password sees only
 *    this page (and sign-out) until they change it.
 *  - Reset 2FA (task dsh-1b): an admin switches a user's two-step sign-in off (lost phone and recovery codes); their
 *    sessions end, and the Status column shows who has 2FA on.
 * Testmarket only, like the rest of the dashboard.
 */

export const STAFF_PATH = '/admin/staff';
export { PASSWORD_PATH };

const STATUS_WORDS: Readonly<Record<string, string>> = { ACTIVE: 'Active', DISABLED: 'Switched off' };

/** Refusals of the staff rules that have no entry in ERROR_WORDS. */
const STAFF_PROBLEM_WORDS: Readonly<Record<string, string>> = {
  ROLE_TOO_HIGH: 'You cannot give a role above your own.',
  NOT_YOURSELF: 'You cannot do this to your own user. Ask another admin, or change your own password on the Password page.',
  EMAIL_TAKEN: 'A staff user with that email already exists.',
};

const BACK_TO_STAFF = `<p><a href="${STAFF_PATH}">Back to Staff</a></p>`;

/** Runs a staff change; a refusal with its own words becomes a plain-words page with the same status. */
async function withStaffWords(res: ServerResponse, who: DashboardSession, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    const words = err instanceof HttpError ? STAFF_PROBLEM_WORDS[err.code] : undefined;
    if (!words || !(err instanceof HttpError)) throw err;
    showPage(res, who, err.status === 409 ? 'Cannot do that right now' : 'Not allowed', `<p class="problem">${esc(words)}</p>${BACK_TO_STAFF}`, err.status);
  }
}

function roleOptions(roles: readonly string[], selected?: string): string {
  return roles.map((r) => `<option value="${esc(r)}"${r === selected ? ' selected' : ''}>${esc(wordFor(ROLE_WORDS, r))}</option>`).join('');
}

function statusCell(user: Row): string {
  const status = String(user['status']);
  const main = badge(STATUS_WORDS[status] ?? status, status === 'ACTIVE' ? 'good' : 'bad');
  const twoFactor = user['totp_enabled_at'] ? badge('2FA on', 'good') : badge('No 2FA');
  return user['must_change_password'] ? `${main} ${twoFactor} ${badge('Has a one-time password', 'warn')}` : `${main} ${twoFactor}`;
}

function actionsCell(staff: StaffPrincipal, csrf: string, user: Row): string {
  const userId = String(user['user_id']);
  if (userId === staff.userId) return `This is you. <a href="${PASSWORD_PATH}">Change your password</a> · <a href="${TWO_FACTOR_PATH}">Two-step sign-in</a>`;
  // A Dreidas admin stays a Dreidas admin and a dealership user stays a dealership user (add a new user instead).
  const roles = grantableRoles(staff).filter((r) => (r === 'platform_admin') === (user['role'] === 'platform_admin'));
  const roleForm =
    roles.length > 1
      ? `<form method="post" action="${esc(adminPath('staff', userId, 'role'))}" class="inline">${csrfField(csrf)}` +
        `<select name="role" aria-label="Role">${roleOptions(roles, String(user['role']))}</select><button type="submit">Change role</button></form> `
      : '';
  const button = (action: string, label: string) =>
    `<form method="post" action="${esc(adminPath('staff', userId, action))}" class="inline">${csrfField(csrf)}<button type="submit">${esc(label)}</button></form>`;
  const toggle = user['status'] === 'ACTIVE' ? button('disable', 'Switch off') : button('enable', 'Switch on');
  const resetTwoFactor = user['totp_enabled_at'] ? ` ${button('reset-2fa', 'Reset 2FA')}` : '';
  return `${roleForm}${button('reset-password', 'Reset password')} ${toggle}${resetTwoFactor}`;
}

async function tenantOptions(cloud: Cloud): Promise<string> {
  const tenants = await cloud.db.query('SELECT tenant_id, name FROM tenants ORDER BY name, tenant_id');
  return tenants.map((t) => `<option value="${esc(t['tenant_id'])}">${esc(t['name'])}</option>`).join('');
}

async function addForm(cloud: Cloud, staff: StaffPrincipal, csrf: string): Promise<string> {
  const tenantField =
    staff.role === 'platform_admin'
      ? `<label>Dealership group (tenant) <select name="tenant_id"><option value="">None (only for a Dreidas admin)</option>${await tenantOptions(cloud)}</select></label>`
      : '<input type="hidden" name="tenant_id" value="">';
  return `<h2>Add a staff user</h2>
<p>The new user gets a one-time password, shown once on the next page. Give it to them in person or by phone, never by
email or chat. They must choose their own password the first time they sign in.</p>
<form method="post" action="${STAFF_PATH}">${csrfField(csrf)}
<label>Email <input name="email" type="email" autocomplete="off" required maxlength="200"></label>
<label>Role <select name="role">${roleOptions(grantableRoles(staff), 'operator')}</select></label>
${tenantField}
<button type="submit">Add user</button></form>`;
}

/** The answer page that shows a one-time password once. Not cached, never logged, never stored in plain text. */
function showOneTime(res: ServerResponse, who: DashboardSession, title: string, user: Row, password: string, status: number): void {
  res.setHeader('cache-control', 'no-store');
  const body = `<p class="callout">One-time password for <strong>${esc(user['email'])}</strong>. It is shown only now: write it
down for the user before you leave this page. They must change it the first time they sign in.</p>
<p><code class="code" id="one-time">${esc(password)}</code></p>${BACK_TO_STAFF}`;
  showPage(res, who, title, body, status);
}

export function registerStaffPages(kit: DashboardKit, router: Router, cloud: Cloud): void {
  kit.page(STAFF_PATH, async ({ res }, who) => {
    if (!canManageStaff(who.staff)) throw new HttpError(403, 'ADMIN_ONLY');
    const users = await listStaffUsers(cloud, who.staff);
    const platform = who.staff.role === 'platform_admin';
    const rows = users.map((u) => [
      esc(u['email']),
      ...(platform ? [u['tenant_id'] === null ? 'Dreidas' : esc(u['tenant_name'] ?? u['tenant_id'])] : []),
      esc(wordFor(ROLE_WORDS, u['role'])),
      statusCell(u),
      fmtTime(u['last_sign_in_at']),
      actionsCell(who.staff, who.csrf, u),
    ]);
    const headers = ['Email', ...(platform ? ['Dealership group'] : []), 'Role', 'Status', 'Last sign-in', 'Actions'];
    const intro = platform
      ? 'Staff users of every dealership group. Switching a user off or resetting their password signs them out everywhere.'
      : 'Admins and operators of your dealership group. Switching a user off or resetting their password signs them out everywhere.';
    showPage(res, who, 'Staff', `<p>${esc(intro)}</p>${table(headers, rows, 'No staff users yet.')}${await addForm(cloud, who.staff, who.csrf)}`);
  });

  kit.action(STAFF_PATH, async ({ res }, who, form) => {
    await withStaffWords(res, who, async () => {
      const { user, oneTimePassword } = await addStaffUser(cloud, who.staff, {
        email: formText(form, 'email'),
        role: formText(form, 'role'),
        tenantId: formText(form, 'tenant_id') || null,
      });
      showOneTime(res, who, 'Staff user added', user, oneTimePassword, 201);
    });
  });

  kit.action('/admin/staff/:userId/reset-password', async ({ res, params }, who) => {
    await withStaffWords(res, who, async () => {
      const { user, oneTimePassword } = await resetStaffPassword(cloud, who.staff, params['userId']!);
      showOneTime(res, who, 'Password reset', user, oneTimePassword, 200);
    });
  });

  for (const [action, status] of [['disable', 'DISABLED'], ['enable', 'ACTIVE']] as const) {
    kit.action(`/admin/staff/:userId/${action}`, async ({ res, params }, who) => {
      await withStaffWords(res, who, async () => {
        await setStaffStatus(cloud, who.staff, params['userId']!, status);
        redirect(res, STAFF_PATH);
      });
    });
  }

  // dsh-1b: switches the user's 2FA off; their sessions end. Audited (STAFF_2FA_RESET).
  kit.action('/admin/staff/:userId/reset-2fa', async ({ res, params }, who) => {
    await withStaffWords(res, who, async () => {
      await resetStaffTwoFactor(cloud, who.staff, params['userId']!);
      redirect(res, STAFF_PATH);
    });
  });

  kit.action('/admin/staff/:userId/role', async ({ res, params }, who, form) => {
    await withStaffWords(res, who, async () => {
      await changeStaffRole(cloud, who.staff, params['userId']!, formText(form, 'role'));
      redirect(res, STAFF_PATH);
    });
  });

  // The password page takes a session that must still change its one-time password, so it uses the router directly.
  // A session owing its 2FA code, or one that must enrol first (META_LISTER_STAFF_2FA=required), goes to that page.
  const passwordPage = (
    ctx: RouteContext,
    session: AnyStaffSession,
    status: number,
    note?: { problem?: string; done?: boolean },
  ) => {
    const csrf = csrfToken(cloud, session.sessionToken);
    const intro = session.mustChangePassword
      ? '<p class="callout">You signed in with a one-time password. Choose your own password to continue.</p>'
      : '';
    const message = note?.problem
      ? `<p class="problem">${esc(note.problem)}</p>`
      : note?.done
        ? '<p class="callout">Your password is changed. Your other sessions were signed out.</p>'
        : '';
    const form = `<p>Signed in as <strong>${esc(session.email)}</strong>.</p>
<form method="post" action="${PASSWORD_PATH}">${csrfField(csrf)}
<input type="email" name="username" value="${esc(session.email)}" autocomplete="username" hidden>
<label>Current password <input name="current" type="password" autocomplete="current-password" required></label>
<label>New password (at least ${MIN_PASSWORD_LENGTH} characters) <input name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required></label>
<label>New password again <input name="confirm" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required></label>
<button type="submit">Change password</button></form>`;
    ctx.res.setHeader('cache-control', 'no-store');
    if (session.mustChangePassword) {
      const signOut = `<form method="post" action="/admin/logout">${csrfField(csrf)}<button type="submit">Sign out</button></form>`;
      sendPage(ctx.res, status, renderPublicPage({ title: 'Change your password', body: `${intro}${message}${form}${signOut}` }));
    } else {
      const twoFactor = `<p>Two-step sign-in is ${session.twoFactorOn ? 'on' : 'off'}. <a href="${TWO_FACTOR_PATH}">${session.twoFactorOn ? 'See its status' : 'Set it up'}</a></p>`;
      sendPage(ctx.res, status, renderPage({ title: 'Change your password', staff: session.staff, csrf, body: `${message}${form}${twoFactor}` }));
    }
  };

  router.get(PASSWORD_PATH, async (ctx) => {
    let who: { staff: StaffPrincipal; csrf: string } | null = null;
    try {
      const session = await passwordSessionFromRequest(cloud, ctx.req);
      if (!session) return redirect(ctx.res, `/admin/login?next=${encodeURIComponent(PASSWORD_PATH)}`);
      if (session.stage === 'CODE' || session.stage === 'ENROL') return redirect(ctx.res, stagePath(session.stage));
      if (!session.mustChangePassword) who = { staff: session.staff, csrf: csrfToken(cloud, session.sessionToken) };
      passwordPage(ctx, session, 200, { done: ctx.url.searchParams.get('changed') === '1' });
    } catch (err) {
      sendError(ctx, err, who);
    }
  });

  router.post(PASSWORD_PATH, async (ctx) => {
    let who: { staff: StaffPrincipal; csrf: string } | null = null;
    try {
      const session = await passwordSessionFromRequest(cloud, ctx.req);
      if (!session) return redirect(ctx.res, '/admin/login');
      if (session.stage === 'CODE' || session.stage === 'ENROL') return redirect(ctx.res, stagePath(session.stage));
      if (!session.mustChangePassword) who = { staff: session.staff, csrf: csrfToken(cloud, session.sessionToken) };
      const form = await readDashboardForm(ctx, 10_000);
      assertCsrf(cloud, session.sessionToken, form.get('csrf'));
      const text = (name: string) => {
        const value = form.get(name);
        return typeof value === 'string' ? value : '';
      };
      const result = await changeOwnPassword(cloud, {
        userId: session.staff.userId,
        sessionToken: session.sessionToken,
        current: text('current'),
        password: text('password'),
        confirm: text('confirm'),
        address: clientAddress(ctx.req, cloud.config.trustProxy),
      });
      if (!result.ok) return passwordPage(ctx, session, 400, { problem: result.problem });
      // After a one-time password: straight on, or to the enrolment page when 2FA is required and not yet set up.
      const onward = cloud.config.staffTwoFactor === 'required' && !session.twoFactorOn ? TWO_FACTOR_PATH : '/admin/jobs';
      redirect(ctx.res, session.mustChangePassword ? onward : `${PASSWORD_PATH}?changed=1`);
    } catch (err) {
      sendError(ctx, err, who);
    }
  });
}
