import { HttpError, readForm, redirect, type RouteContext, type Router } from '../../shared/http.js';
import { createLogger } from '../../shared/log.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { describeError, esc, HOME_PATH, renderPage, renderPublicPage, sendPage } from './layout.js';
import { assertCsrf, csrfToken, staffSessionFromRequest } from './session.js';
import { facebookLiveCounts } from '../services/facebook-posting.js';
import { countWaitingReplies } from '../services/reply-drafts.js';
import { facebookStatusLine } from './words.js';

export interface DashboardSession {
  staff: StaffPrincipal;
  sessionToken: string;
  csrf: string;
  /** The requested path, so the navigation can mark the current page. */
  path?: string;
  /** The status line under the top bar, computed from the cloud's settings for this request (dsh-4). */
  platformStatus?: string;
  /** Replies waiting for a person, shown on the Replies menu entry (dsh-reply-review). */
  replyCount?: number;
}

export type PageHandler = (ctx: RouteContext, session: DashboardSession) => unknown;
export type ActionHandler = (ctx: RouteContext, session: DashboardSession, form: FormData) => unknown;

export interface DashboardKit {
  /** GET page for signed-in staff. Without a session the visitor is sent to the sign-in page. */
  page(path: string, handler: PageHandler): void;
  /** POST action for signed-in staff: reads the form, checks its CSRF value, then runs the handler. */
  action(path: string, handler: ActionHandler, opts?: { limitBytes?: number }): void;
}

export const DEFAULT_FORM_BYTES = 100_000;

/**
 * Reads a dashboard form. A body that declares more than the limit is refused before it is read: readBody's own 413 is
 * thrown while reading, which tears the connection down, so the browser would show a network error instead of the page.
 * No "Connection: close": Node discards the rest of the upload as it arrives, and the page reaches the browser.
 */
export async function readDashboardForm(ctx: RouteContext, limitBytes = DEFAULT_FORM_BYTES): Promise<FormData> {
  if (Number(ctx.req.headers['content-length'] ?? 0) > limitBytes) {
    ctx.req.resume();
    throw new HttpError(413, 'BODY_TOO_LARGE');
  }
  return readForm(ctx.req, limitBytes);
}

const logger = createLogger({ svc: 'cloud', part: 'dashboard' });

/** Shows any error as a plain-words page. Unexpected errors are logged without form contents. */
export function sendError(ctx: RouteContext, err: unknown, who: { staff: StaffPrincipal; csrf: string; path?: string; platformStatus?: string; replyCount?: number } | null): void {
  const { status, title, text } = describeError(err);
  if (status >= 500) logger.log('error', 'dashboard request failed', { method: ctx.req.method, path: ctx.url.pathname, error: String(err) });
  if (ctx.res.headersSent) {
    ctx.res.destroy();
    return;
  }
  const body = `<p class="problem">${esc(text)}</p><p><a href="${HOME_PATH}">Back to the dashboard</a></p>`;
  sendPage(ctx.res, status, who ? renderPage({ title, staff: who.staff, csrf: who.csrf, body, path: who.path, platformStatus: who.platformStatus, replyCount: who.replyCount }) : renderPublicPage({ title, body }));
}

export function createDashboardKit(router: Router, cloud: Cloud): DashboardKit {
  const signedIn = async (ctx: RouteContext): Promise<DashboardSession | null> => {
    const session = await staffSessionFromRequest(cloud, ctx.req);
    if (!session) return null;
    // D47: the enabled count comes from the database (the staff member's own tenant; every tenant for a Dreidas admin).
    const counts = await facebookLiveCounts(cloud.db, session.staff.role === 'platform_admin' ? null : session.staff.tenantId);
    const replyCount = await countWaitingReplies(cloud.db, session.staff);
    return {
      ...session,
      csrf: csrfToken(cloud, session.sessionToken),
      path: ctx.url.pathname,
      platformStatus: facebookStatusLine(cloud.config, counts),
      replyCount,
    };
  };
  return {
    page(path, handler) {
      router.get(path, async (ctx) => {
        let who: DashboardSession | null = null;
        try {
          who = await signedIn(ctx);
          if (!who) return redirect(ctx.res, `/admin/login?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
          await handler(ctx, who);
        } catch (err) {
          sendError(ctx, err, who);
        }
      });
    },
    action(path, handler, opts = {}) {
      const limitBytes = opts.limitBytes ?? DEFAULT_FORM_BYTES;
      router.post(path, async (ctx) => {
        let who: DashboardSession | null = null;
        try {
          who = await signedIn(ctx);
          if (!who) return redirect(ctx.res, '/admin/login');
          const form = await readDashboardForm(ctx, limitBytes);
          assertCsrf(cloud, who.sessionToken, form.get('csrf'));
          await handler(ctx, who, form);
        } catch (err) {
          sendError(ctx, err, who);
        }
      });
    },
  };
}

export function formText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

/** Textarea value with browser line endings (CRLF) turned into plain newlines. */
export function formMultiline(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}

/** A whole number typed by a person: "$23,995" and "42 115" are accepted. */
export function formWholeNumber(form: FormData, name: string, label: string, max: number): number {
  const raw = formText(form, name).replace(/[$,\s]/g, '');
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'INVALID_INPUT', `${label} must be a whole number.`);
  const value = Number(raw);
  if (value > max) throw new HttpError(400, 'INVALID_INPUT', `${label} must be ${max.toLocaleString('en-US')} or less.`);
  return value;
}
