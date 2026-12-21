import { randomToken } from '../../shared/crypto.js';
import { redirect, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import { attemptStaffLogin } from '../services/tenancy.js';
import { createDashboardKit, readDashboardForm, sendError } from './kit.js';
import { csrfField, esc, HOME_PATH, renderPublicPage, sendPage } from './layout.js';
import {
  assertCsrf,
  assertLoginCsrf,
  clientAddress,
  clearedLoginCookie,
  clearedSessionCookie,
  endStaffSession,
  LOGIN_COOKIE,
  loginCookie,
  loginCsrfToken,
  readCookie,
  passwordSessionFromRequest,
  sessionCookie,
  stagePath,
} from './session.js';
import { registerStaffPages } from './staff-page.js';
import { registerTwoFactorPages } from './two-factor-page.js';
// Page module imports (one per *-page.ts file).
import { registerOverviewPages } from './overview-page.js';
import { registerHealthPages } from './health-page.js';
import { registerDealershipPages } from './dealerships-page.js';
import { registerDevicePages } from './devices-page.js';
import { registerAccountPages } from './accounts-page.js';
import { registerVehiclePages } from './vehicles-page.js';
import { registerListingPages } from './listings-page.js';
import { registerJobPages } from './jobs-page.js';
import { registerLeadPages } from './leads-page.js';
import { registerSourcePages } from './sources-page.js';
import { registerInventoryPages } from './inventory-page.js';
import { registerPlanPages } from './plans-page.js';
import { registerExceptionPages } from './exceptions-page.js';
import { registerUnknownWatchActions } from './unknown-watch-view.js';
import { registerGhlPages } from './ghl-page.js';
import { registerPolicyPages } from './policies-page.js';
import { registerPilotPages } from './pilot-page.js';
import { registerAlertPages } from './alerts-page.js';
import { registerBrowserPages } from './browsers-page.js';
import { registerReplyPages } from './replies-page.js';
import { registerSetupPages } from './setup-page.js';
import { registerSoldStaffPages } from './sold-page.js';

/** Where to go after signing in: only a path inside the dashboard, never another site. */
export function safeNext(value: unknown): string {
  return typeof value === 'string' && /^\/admin(?:[/?][\x21-\x7e]*)?$/.test(value) ? value : HOME_PATH;
}

const WRONG_TEXT = 'Wrong email or password.';
/** The same words for a locked email and a throttled address. */
export function tooManyText(cloud: Cloud): string {
  const minutes = Math.max(1, Math.ceil(cloud.config.staffLockoutSeconds / 60));
  return `Too many sign-in attempts. Wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`;
}

function loginBody(opts: { csrf: string; next: string; error?: string }): string {
  return `${opts.error ? `<p class="problem">${esc(opts.error)}</p>` : ''}
<form method="post" action="/admin/login">${csrfField(opts.csrf)}<input type="hidden" name="next" value="${esc(opts.next)}">
<label>Email <input name="email" type="email" autocomplete="username" required></label>
<label>Password <input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">Sign in</button></form>`;
}

/** The operator dashboard: server-rendered pages under /admin/. Mounted after the JSON admin API. */
export function dashboardRoutes(router: Router, cloud: Cloud): void {
  const kit = createDashboardKit(router, cloud);

  const showLogin = (ctx: RouteContext, status: number, opts: { next: string; error?: string }) => {
    const nonce = randomToken(16);
    ctx.res.setHeader('set-cookie', loginCookie(ctx.req, nonce));
    sendPage(ctx.res, status, renderPublicPage({ title: 'Sign in', body: loginBody({ csrf: loginCsrfToken(cloud, nonce), ...opts }) }));
  };

  router.get('/admin/login', async (ctx) => {
    try {
      const session = await passwordSessionFromRequest(cloud, ctx.req);
      if (session) return redirect(ctx.res, session.stage === 'FULL' ? HOME_PATH : stagePath(session.stage));
      showLogin(ctx, 200, { next: safeNext(ctx.url.searchParams.get('next')) });
    } catch (err) {
      sendError(ctx, err, null);
    }
  });

  router.post('/admin/login', async (ctx) => {
    try {
      const form = await readDashboardForm(ctx, 10_000);
      assertLoginCsrf(cloud, readCookie(ctx.req, LOGIN_COOKIE), form.get('csrf'));
      const next = safeNext(form.get('next'));
      const email = form.get('email');
      const password = form.get('password');
      // Sign-in limits (dsh-1a): an unknown email, a wrong password and a switched-off user get the same 401 page; a
      // locked email and a throttled address get the same 429 page. Neither tells whether the email exists.
      const login =
        typeof email === 'string' && typeof password === 'string' && email.trim() !== '' && password !== ''
          ? await attemptStaffLogin(cloud, { email, password, address: clientAddress(ctx.req, cloud.config.trustProxy) })
          : ({ ok: false, reason: 'WRONG' } as const);
      if (!login.ok && login.reason === 'WRONG') return showLogin(ctx, 401, { next, error: WRONG_TEXT });
      if (!login.ok) return showLogin(ctx, 429, { next, error: tooManyText(cloud) });
      ctx.res.setHeader('set-cookie', [clearedLoginCookie(ctx.req), sessionCookie(ctx.req, login.token, cloud.config.staffTokenTtlSeconds)]);
      // A one-time password opens only the password page until it is changed; with 2FA on, the code page comes first
      // (dsh-1b); with 2FA required and not yet set up, the enrolment page.
      // A fully signed-in visitor goes straight to next (the Overview by default); the code page keeps its plain address when
      // there is no particular next page.
      redirect(ctx.res, login.stage === 'FULL' ? next : next === HOME_PATH ? stagePath(login.stage) : stagePath(login.stage, next));
    } catch (err) {
      sendError(ctx, err, null);
    }
  });

  // Sign-out also works for a session that must still change its one-time password (the kit would not see it).
  router.post('/admin/logout', async (ctx) => {
    try {
      const form = await readDashboardForm(ctx);
      const session = await passwordSessionFromRequest(cloud, ctx.req);
      if (session) {
        assertCsrf(cloud, session.sessionToken, form.get('csrf'));
        await endStaffSession(cloud, session.sessionToken);
      }
      ctx.res.setHeader('set-cookie', clearedSessionCookie(ctx.req));
      redirect(ctx.res, '/admin/login');
    } catch (err) {
      sendError(ctx, err, null);
    }
  });

  kit.page('/admin', ({ res }) => redirect(res, HOME_PATH));

  // Page modules (one call per *-page.ts file).
  registerOverviewPages(kit, cloud);
  registerUnknownWatchActions(kit, cloud);
  registerHealthPages(kit, cloud);
  registerAlertPages(kit, cloud);
  registerDealershipPages(kit, cloud);
  registerSetupPages(kit, cloud);
  registerDevicePages(kit, cloud);
  registerAccountPages(kit, cloud);
  registerSoldStaffPages(kit, cloud); // the Sold page for any salesperson (sold-2); 404 while the Sold page is off
  registerBrowserPages(kit, router, cloud);
  registerReplyPages(kit, router, cloud);
  registerPilotPages(kit, cloud);
  registerVehiclePages(kit, cloud);
  registerListingPages(kit, cloud);
  registerJobPages(kit, cloud);
  registerLeadPages(kit, cloud);
  registerSourcePages(kit, cloud);
  registerInventoryPages(kit, cloud);
  registerPlanPages(kit, cloud);
  registerExceptionPages(kit, cloud);
  registerPolicyPages(kit, cloud);
  registerGhlPages(kit, cloud);
  registerStaffPages(kit, router, cloud);
  registerTwoFactorPages(router, cloud);
}
