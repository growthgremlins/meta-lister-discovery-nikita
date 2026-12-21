import { redirect, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import {
  confirmTwoFactorEnrolment,
  startTwoFactorEnrolment,
  twoFactorStatus,
  TWO_FACTOR_ISSUER,
  verifySecondFactor,
} from '../services/tenancy.js';
import { groupedKey, qrSvg, RECOVERY_CODE_COUNT } from '../services/totp.js';
import { readDashboardForm, sendError } from './kit.js';
import { csrfField, esc, renderPage, renderPublicPage, sendPage } from './layout.js';
import { safeNext } from './routes.js';
import {
  assertCsrf,
  clearedSessionCookie,
  clientAddress,
  csrfToken,
  passwordSessionFromRequest,
  stagePath,
  TWO_FACTOR_CODE_PATH,
  TWO_FACTOR_PATH,
  type AnyStaffSession,
} from './session.js';

/*
 * Two-step sign-in for staff (task dsh-1b, D45: the dashboard goes public).
 *  - /admin/2fa: set up an authenticator app. The page shows the otpauth URI as a QR code (drawn here as inline SVG,
 *    no script, no outside service) and the same key as text, and takes one code from the app to switch 2FA on. Then it
 *    shows 10 single-use recovery codes once (not cached). After that the page shows only that 2FA is on and how many
 *    recovery codes are left: the key is never shown again. With META_LISTER_STAFF_2FA=required a user without 2FA is
 *    held here (public layout, sign-out only) until they finish.
 *  - /admin/2fa/code: the step after the password for a user with 2FA on: a code from the app or a recovery code. Its
 *    own attempt limit and lockout (services/tenancy.ts verifySecondFactor); a lock ends the half session.
 * Both take sessions that are not yet FULL, so they use the router directly and check the stage themselves.
 * Testmarket only, like the rest of the dashboard.
 */

function signOutForm(csrf: string): string {
  return `<form method="post" action="/admin/logout">${csrfField(csrf)}<button type="submit">Sign out</button></form>`;
}

function tooManyText(cloud: Cloud): string {
  const minutes = Math.max(1, Math.ceil(cloud.config.staffLockoutSeconds / 60));
  return `Too many tries. Wait ${minutes} minutes, then sign in again. If you lost your phone and your recovery codes, ask an admin to reset your two-step sign-in.`;
}

/** The page frame: the staff layout for a FULL session, the public one (no menu) while the session is held here. */
function sendFramed(ctx: RouteContext, cloud: Cloud, session: AnyStaffSession, status: number, title: string, body: string): void {
  const csrf = csrfToken(cloud, session.sessionToken);
  ctx.res.setHeader('cache-control', 'no-store');
  if (session.stage === 'FULL') {
    sendPage(ctx.res, status, renderPage({ title, staff: session.staff, csrf, body }));
  } else {
    sendPage(ctx.res, status, renderPublicPage({ title, body: `${body}${signOutForm(csrf)}` }));
  }
}

function whoOf(cloud: Cloud, session: AnyStaffSession | null): { staff: StaffPrincipal; csrf: string } | null {
  return session && session.stage === 'FULL' ? { staff: session.staff, csrf: csrfToken(cloud, session.sessionToken) } : null;
}

export function registerTwoFactorPages(router: Router, cloud: Cloud): void {
  const enrolmentPage = async (ctx: RouteContext, session: AnyStaffSession, status: number, problem?: string) => {
    if (session.twoFactorOn) {
      const { recoveryCodesLeft } = await twoFactorStatus(cloud, session.staff.userId);
      const low = recoveryCodesLeft <= 3 ? ' When they run out, ask an admin to reset your two-step sign-in and set it up again.' : '';
      return sendFramed(
        ctx,
        cloud,
        session,
        200,
        'Two-step sign-in',
        `<p class="callout">Two-step sign-in is on for <strong>${esc(session.email)}</strong>. Each sign-in asks for a code from your authenticator app.</p>
<p>Recovery codes left: <strong>${recoveryCodesLeft} of ${RECOVERY_CODE_COUNT}</strong>.${esc(low)}</p>`,
      );
    }
    const pending = await startTwoFactorEnrolment(cloud, session.staff.userId);
    if (!pending) return redirect(ctx.res, TWO_FACTOR_PATH);
    const csrf = csrfToken(cloud, session.sessionToken);
    const intro =
      session.stage === 'ENROL'
        ? '<p class="callout">Two-step sign-in is required here: you must set up an authenticator app before you continue.</p>'
        : '';
    const body = `${intro}${problem ? `<p class="problem">${esc(problem)}</p>` : ''}
<p>1. Open an authenticator app on your phone (for example Google Authenticator, Microsoft Authenticator or 1Password) and scan this code.</p>
<div class="qr">${qrSvg(pending.uri, `${TWO_FACTOR_ISSUER} two-step sign-in key for ${session.email}`)}</div>
<p>Cannot scan? Add an account by hand: account <strong>${esc(session.email)}</strong>, time based, key:</p>
<p><code id="totp-key">${esc(groupedKey(pending.secretBase32))}</code></p>
<p>Keep this key to yourself: anyone who has it can make your codes. It is shown only until you finish here.</p>
<p>2. Type the 6-digit code the app shows now.</p>
<form method="post" action="${TWO_FACTOR_PATH}">${csrfField(csrf)}
<label>Code <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required></label>
<button type="submit">Switch on two-step sign-in</button></form>`;
    sendFramed(ctx, cloud, session, status, 'Set up two-step sign-in', body);
  };

  router.get(TWO_FACTOR_PATH, async (ctx) => {
    let session: AnyStaffSession | null = null;
    try {
      session = await passwordSessionFromRequest(cloud, ctx.req);
      if (!session) return redirect(ctx.res, `/admin/login?next=${encodeURIComponent(TWO_FACTOR_PATH)}`);
      if (session.stage === 'CODE' || session.stage === 'PASSWORD') return redirect(ctx.res, stagePath(session.stage));
      await enrolmentPage(ctx, session, 200);
    } catch (err) {
      sendError(ctx, err, whoOf(cloud, session));
    }
  });

  router.post(TWO_FACTOR_PATH, async (ctx) => {
    let session: AnyStaffSession | null = null;
    try {
      session = await passwordSessionFromRequest(cloud, ctx.req);
      if (!session) return redirect(ctx.res, '/admin/login');
      if (session.stage === 'CODE' || session.stage === 'PASSWORD') return redirect(ctx.res, stagePath(session.stage));
      const form = await readDashboardForm(ctx, 10_000);
      assertCsrf(cloud, session.sessionToken, form.get('csrf'));
      if (session.twoFactorOn) return redirect(ctx.res, TWO_FACTOR_PATH);
      const code = form.get('code');
      const result = await confirmTwoFactorEnrolment(cloud, {
        userId: session.staff.userId,
        sessionToken: session.sessionToken,
        code: typeof code === 'string' ? code : '',
      });
      if (!result.ok) return await enrolmentPage(ctx, session, 400, result.problem);
      const list = result.recoveryCodes.map((c) => `<li><code class="recovery">${esc(c)}</code></li>`).join('');
      const done: AnyStaffSession = { ...session, twoFactorOn: true, stage: 'FULL' };
      sendFramed(
        ctx,
        cloud,
        done,
        200,
        'Two-step sign-in is on',
        `<p class="callout">Two-step sign-in is on. Your other sessions were signed out.</p>
<p>These ${result.recoveryCodes.length} recovery codes are shown only now. Write them down or print them and keep them somewhere
safe. Each one works once, in place of a code from the app, if you lose your phone.</p>
<ol class="recovery-codes">${list}</ol>
<p><a href="/admin/jobs">Continue to the dashboard</a></p>`,
      );
    } catch (err) {
      sendError(ctx, err, whoOf(cloud, session));
    }
  });

  const codePage = (ctx: RouteContext, session: AnyStaffSession, status: number, next: string, problem?: string) => {
    const csrf = csrfToken(cloud, session.sessionToken);
    const body = `${problem ? `<p class="problem">${esc(problem)}</p>` : ''}
<p>Signed in as <strong>${esc(session.email)}</strong>. Type the 6-digit code from your authenticator app, or one of your recovery codes.</p>
<form method="post" action="${TWO_FACTOR_CODE_PATH}">${csrfField(csrf)}
<input type="hidden" name="next" value="${esc(next)}">
<label>Code <input name="code" autocomplete="one-time-code" maxlength="20" required autofocus></label>
<button type="submit">Continue</button></form>`;
    sendFramed(ctx, cloud, session, status, 'Two-step sign-in', body);
  };

  router.get(TWO_FACTOR_CODE_PATH, async (ctx) => {
    try {
      const session = await passwordSessionFromRequest(cloud, ctx.req);
      if (!session) return redirect(ctx.res, '/admin/login');
      const next = safeNext(ctx.url.searchParams.get('next'));
      if (session.stage !== 'CODE') return redirect(ctx.res, stagePath(session.stage, next));
      codePage(ctx, session, 200, next);
    } catch (err) {
      sendError(ctx, err, null);
    }
  });

  router.post(TWO_FACTOR_CODE_PATH, async (ctx) => {
    try {
      const session = await passwordSessionFromRequest(cloud, ctx.req);
      if (!session) return redirect(ctx.res, '/admin/login');
      const form = await readDashboardForm(ctx, 10_000);
      const next = safeNext(form.get('next'));
      if (session.stage !== 'CODE') return redirect(ctx.res, stagePath(session.stage, next));
      assertCsrf(cloud, session.sessionToken, form.get('csrf'));
      const code = form.get('code');
      const result = await verifySecondFactor(cloud, {
        sessionToken: session.sessionToken,
        code: typeof code === 'string' ? code : '',
        address: clientAddress(ctx.req, cloud.config.trustProxy),
      });
      if (result.ok) {
        const after = await passwordSessionFromRequest(cloud, ctx.req);
        return redirect(ctx.res, after ? stagePath(after.stage, next) : '/admin/login');
      }
      if (result.reason === 'NO_SESSION') return redirect(ctx.res, '/admin/login');
      if (result.reason === 'WRONG') return codePage(ctx, session, 401, next, 'That code is not right. Type the code the app shows now, or a recovery code.');
      // LOCKED (the half session has ended) or THROTTLED: the same 429 page.
      if (result.reason === 'LOCKED') ctx.res.setHeader('set-cookie', clearedSessionCookie(ctx.req));
      ctx.res.setHeader('cache-control', 'no-store');
      sendPage(ctx.res, 429, renderPublicPage({ title: 'Two-step sign-in', body: `<p class="problem">${esc(tooManyText(cloud))}</p><p><a href="/admin/login">Sign in</a></p>` }));
    } catch (err) {
      sendError(ctx, err, null);
    }
  });
}
