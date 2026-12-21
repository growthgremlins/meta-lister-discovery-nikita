import type { IncomingMessage } from 'node:http';
import { HttpError, readForm, redirect, sendBytes, sendHtml, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import { createLogger, type Logger } from '../../shared/log.js';
import type { EnrollmentRelay } from '../api/enrollment-ws.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { cancelEnrollment, enrollmentOverview, issueViewerTicket, signInStartRefusal, startEnrollment } from '../services/enrollment.js';
import { assertTenantAccess, notFound } from '../services/util.js';
import { esc, facts, renderPage } from './layout.js';
import { assertCsrf, csrfToken, staffSessionFromRequest } from './session.js';
import { SIGNED_IN_SCREEN } from './words.js';
import { ACCOUNT_STATUS_WORDS, FACEBOOK_ACCOUNT_RULE_WORDS, PLATFORM_WORDS, ROLE_WORDS, STATUS_REASON_WORDS, wordFor } from './words.js';

/*
 * Dashboard page for remote sign-in (acceptance gate B): /admin/accounts/<accountId>/enroll. Staff start a session;
 * the salesperson then signs in to their own browser on the dealership computer through a live picture of it.
 * Layout, staff session and CSRF come from the operator dashboard (plan C).
 */

const VIEWER_SCRIPT_PATH = '/admin/assets/enrollment-viewer.js';
/** The session states a viewer ticket is given for, as in enrollment.ts. */
const OPEN_STATES = ['REQUESTED', 'ACTIVE'];

interface Who {
  staff: StaffPrincipal;
  sessionToken: string;
  csrf: string;
}

const NOTICES: Readonly<Record<string, string>> = {
  ACCOUNT_BUSY: 'Meta Lister is in the middle of a job for this account. Wait a minute, then press Start sign-in again.',
  ACCOUNT_DISABLED: 'This account is turned off, so it cannot be signed in.',
  ACCOUNT_HANDLE_MISSING: 'First add the username this salesperson uses on the site, so Meta Lister can check that the right person signed in.',
  DEVICE_NOT_ACTIVE: 'The dealership computer for this account is not connected to Meta Lister.',
  ACCOUNT_ALREADY_SIGNED_IN: 'This account is already signed in and working, so there is nothing to sign in.',
  DEVICE_BUSY_SIGNING_IN: 'Another salesperson is signing in on this dealership computer right now. Try again when they are done.',
  EXTERNAL_GATE_NOT_PASSED: 'Remote sign-in is not available for this site yet.',
  ...FACEBOOK_ACCOUNT_RULE_WORDS,
};

/**
 * How a sign-in session ended (`end_reason`), in plain words. Only this page shows sessions. The account's own status,
 * reason and site, and the staff role, use plan C's words (`words.ts`), so they read the same on every page.
 */
const REASON_WORDS: Readonly<Record<string, string>> = {
  LOGGED_OUT: 'nobody was signed in',
  CHALLENGED: 'the site asked for a security check',
  WRONG_ACCOUNT: 'a different account was signed in',
  CHECK_FAILED: 'the check could not run',
  DEVICE_DISCONNECTED: 'the dealership computer lost its connection',
  DEVICE_DID_NOT_CONNECT: 'the dealership computer did not answer',
  DEVICE_REVOKED: 'the dealership computer was removed from Meta Lister',
  MAX_DURATION: 'the session ran too long',
  CLOUD_RESTARTED: 'Meta Lister restarted during the sign-in',
  EXTERNAL_GATE_NOT_PASSED: 'this site is not supported yet',
  BROWSER_ERROR: 'the browser on the dealership computer had a problem',
  WORKER_STOPPING: 'the Meta Lister program on the dealership computer restarted',
  DEBUG_LOGGING_ON: 'the dealership computer is in troubleshooting mode, which could write typed keys to its log',
  PROFILE_LOCK_UNAVAILABLE: "the dealership computer could not set up this salesperson's browser profile safely (its install is incomplete: see its log)",
};

const ENDED_WORDS: Readonly<Record<string, string>> = {
  COMPLETED: 'finished: the salesperson is signed in',
  CANCELLED: 'was cancelled',
  EXPIRED: 'timed out',
  FAILED: 'did not finish',
};

function words(table: Readonly<Record<string, string>>, key: unknown): string {
  const k = String(key ?? '');
  return Object.hasOwn(table, k) ? table[k]! : k;
}

/** "LOGGED_OUT" becomes "nobody was signed in". Unknown codes are shown as they are. */
const plainReason = (code: unknown): string => words(REASON_WORDS, code);

/**
 * Plan C's pages allow no scripts at all. This page needs exactly one script from this site and one WebSocket back to
 * this site, so it sends its own policy, as strict as that allows.
 */
function pagePolicy(req: IncomingMessage): string {
  const host = req.headers.host ?? '';
  const sockets = /^[A-Za-z0-9.:[\]-]+$/.test(host) ? ` ws://${host} wss://${host}` : '';
  return `default-src 'none'; script-src 'self'; connect-src 'self'${sockets}; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

function sendEnrollPage(ctx: RouteContext, status: number, html: string): void {
  ctx.res.setHeader('content-security-policy', pagePolicy(ctx.req));
  ctx.res.setHeader('x-frame-options', 'DENY');
  ctx.res.setHeader('x-content-type-options', 'nosniff');
  ctx.res.setHeader('referrer-policy', 'same-origin');
  sendHtml(ctx.res, status, html);
}

function csrfInput(csrf: string): string {
  return `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
}

function factsTable(account: Row): string {
  const reason = account['status_reason'] ? ` (${esc(wordFor(STATUS_REASON_WORDS, account['status_reason']))})` : '';
  return facts([
    ['Salesperson', esc(account['display_name'])],
    ['Site', esc(wordFor(PLATFORM_WORDS, account['platform']))],
    ['Username we expect', esc(account['external_handle'] ?? 'not set')],
    ['Status', `<span data-testid="account-status">${esc(wordFor(ACCOUNT_STATUS_WORDS, account['status']))}</span>${reason}`],
  ]);
}

/** Who started a sign-in and who opened its live screen: on the record, and shown, so watching never goes unseen. */
function peopleLine(session: Row, watchers: Row[]): string {
  const opened =
    watchers.length === 0
      ? ' Nobody has opened the live screen yet.'
      : ` Live screen opened by: ${watchers.map((w) => `${esc(w['email'])} (${esc(wordFor(ROLE_WORDS, w['role']))})`).join(', ')}.`;
  return `<p data-testid="enroll-people">Started by ${esc(session['requested_by_email'])}.${opened}</p>`;
}

/**
 * Why this account cannot start a sign-in now, in plain words, or null when it can: the one start rule that
 * startEnrollment uses (signInStartRefusal, sgn-3). A missing username, a box that is not working and a running job are
 * read when Start is pressed and come back as the notice.
 */
function cannotStart(account: Row, facebookSignIn: boolean): string | null {
  const refusal = signInStartRefusal(account, { facebookSignIn });
  return refusal ? (NOTICES[refusal.code] ?? NOTICES['EXTERNAL_GATE_NOT_PASSED']!) : null;
}

function startBody(account: Row, last: Row | null, watchers: Row[], csrf: string, notice: string, facebookSignIn: boolean): string {
  const lastLine = last
    ? `<p>The last sign-in ${esc(words(ENDED_WORDS, last['state']))}${last['end_reason'] ? ` (${esc(plainReason(last['end_reason']))})` : ''}.</p>${peopleLine(last, watchers)}`
    : '';
  const blocked = cannotStart(account, facebookSignIn);
  const action = blocked
    ? `<p class="callout" data-testid="enroll-unavailable">${esc(blocked)}</p>`
    : `<p class="callout">Do this with the salesperson next to you. When you press Start sign-in, their own browser on the dealership computer opens the sign-in page, and you see it here. The salesperson types their own username and password on this computer. The keys travel through Meta Lister to their browser. Meta Lister never saves them, and it records who opened this screen.</p>
<form method="post" action="/admin/accounts/${esc(account['account_id'])}/enroll">${csrfInput(csrf)}
<button type="submit" data-testid="enroll-start">Start sign-in</button></form>`;
  const showNotice = notice && notice !== blocked;
  return `${showNotice ? `<p class="problem" role="alert" data-testid="enroll-notice">${esc(notice)}</p>` : ''}
${factsTable(account)}${lastLine}
${action}
<p><a href="/admin/accounts">Back to accounts</a></p>`;
}

function screenBody(account: Row, open: Row, watchers: Row[], csrf: string): string {
  const id = esc(open['enrollment_id']);
  return `${factsTable(account)}${peopleLine(open, watchers)}
<section id="enroll" data-enrollment-id="${id}" data-csrf="${esc(csrf)}">
<p id="enroll-status" role="status" aria-live="polite">Connecting to the dealership computer...</p>
<canvas id="enroll-screen" width="1280" height="900" tabindex="0" aria-label="The salesperson's browser on the dealership computer"></canvas>
<p id="enroll-cover" class="callout" data-testid="enroll-cover" hidden>${esc(SIGNED_IN_SCREEN)}</p>
<p>Click the picture, then type as usual. When the site shows that you are signed in, press "I'm signed in".</p>
<p><button type="button" id="enroll-finish" data-testid="enroll-finish">I'm signed in</button></p>
${EXTENSION_BUTTONS('enroll')}
</section>
<form method="post" action="/admin/enrollments/${id}/cancel">${csrfInput(csrf)}
<button type="submit" data-testid="enroll-cancel">Cancel sign-in</button></form>
<p><a href="/admin/accounts">Back to accounts</a></p>
<script src="${VIEWER_SCRIPT_PATH}" defer></script>`;
}

/** Errors on these pages as plain words, never as codes. Server errors go to the cloud's own log. */
function sendProblem(ctx: RouteContext, who: Who | null, err: unknown, logger: Logger): void {
  const status = err instanceof HttpError ? err.status : 500;
  if (status >= 500) logger.log('error', 'sign-in page failed', { method: ctx.req.method, path: ctx.url.pathname, error: String(err) });
  if (ctx.res.headersSent) {
    ctx.res.destroy();
    return;
  }
  const text =
    status === 404
      ? 'That account or sign-in does not exist, or you do not have access to it.'
      : status === 403
        ? 'This form was out of date. Reload the page and try again.'
        : 'Something went wrong. Reload the page to see what happened.';
  const body = `<p class="problem">${esc(text)}</p><p><a href="/admin/accounts">Back to accounts</a></p>`;
  const html = who
    ? renderPage({ title: 'That did not work', staff: who.staff, csrf: who.csrf, body })
    : `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>That did not work</title></head><body>${body}</body></html>`;
  sendEnrollPage(ctx, status, html);
}

/**
 * The two extension page buttons (sgn-3), hidden until the worker reports the feature on for this sign-in. Shared with
 * the remote sign-in link page; prefix is "enroll" here and "link" there.
 */
export const EXTENSION_BUTTONS = (prefix: 'enroll' | 'link'): string =>
  `<p><button type="button" id="${prefix}-extension" data-testid="${prefix}-extension" hidden>Open the Dreidas extension</button>` +
  `<button type="button" id="${prefix}-sign-in-start" data-testid="${prefix}-sign-in-start" hidden>Back to Facebook sign-in</button></p>`;

/**
 * The live-screen client, shared by this page and the remote sign-in link page (remote-sign-in-page.ts). Read with plain
 * JavaScript in the browser. No backticks, no dollar-brace, no backslashes in here.
 * dreidasViewer(cfg): cfg.canvas, cfg.status, cfg.finish (buttons and lines), cfg.cancel (optional button: sends a
 * cancel over the socket), cfg.statusWords, cfg.endedWords, cfg.closeWords (close code -> [words, retry ms or 0,
 * keep Finish]: with retry 0 the page stops, and Finish stays as it is only when keep Finish is true),
 * cfg.extension and cfg.back (optional buttons, sgn-3): shown only while the worker says this sign-in may open its
 * extension activation page; they ask the worker to open that page or to go back to sign-in.
 * cfg.cover (#493): the words shown in the picture's place while the worker hides the screen; the last picture is
 * wiped then, and the extension buttons wait. A new connection starts shown (the cloud says so at once if not).
 * cfg.ticket(ready, problem): gets a socket address and calls ready(url), or problem(words, retry ms or 0).
 * A lost connection is tried again after cfg.retryMs (2000 by default); with cfg.retryMaxMs the wait doubles up to that,
 * and goes back to the start once a socket opens. Without it the wait stays the same (the staff page, as before).
 */
export const VIEWER_CORE = `function dreidasViewer(cfg) {
  'use strict';
  var canvas = cfg.canvas;
  var statusLine = cfg.status;
  var finishButton = cfg.finish;
  var cancelButton = cfg.cancel || null;
  var extensionButtons = [cfg.extension || null, cfg.back || null].filter(Boolean);
  var cover = cfg.cover || null;
  var screenHidden = false;
  var extensionOn = false;
  var draw = canvas.getContext('2d');
  canvas.style.maxWidth = '100%';
  canvas.style.height = 'auto';
  canvas.style.border = '1px solid #888';
  var STATUS = cfg.statusWords;
  var ENDED = cfg.endedWords;
  var KEYS = ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
  var BUTTONS = ['left', 'middle', 'right'];
  var socket = null;
  var ended = false;
  var lastMove = 0;
  var blocked = 0;
  var pressed = null;
  var retryFirst = cfg.retryMs || 2000;
  var retryMax = cfg.retryMaxMs || retryFirst;
  var retryMs = retryFirst;

  function say(text) { if (text) statusLine.textContent = text; }
  function send(message) { if (socket && socket.readyState === 1) socket.send(JSON.stringify(message)); }
  function clamp(value) { return Math.min(1, Math.max(0, value)); }
  function spot(event) {
    var box = canvas.getBoundingClientRect();
    return { x: clamp((event.clientX - box.left) / box.width), y: clamp((event.clientY - box.top) / box.height) };
  }
  function mouse(action, event, button) {
    var p = spot(event);
    var clicks = action === 'move' ? 0 : Math.min(Math.max(event.detail || 1, 1), 3);
    send({ type: 'mouse', action: action, x: p.x, y: p.y, button: button, click_count: clicks });
  }
  function modifiers(event) {
    return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  }
  function sendText(text) {
    var chars = Array.from(String(text)).filter(function (c) { var n = c.charCodeAt(0); return n >= 32 && n !== 127; });
    for (var i = 0; i < chars.length; i += 100) send({ type: 'text', text: chars.slice(i, i + 100).join('') });
  }
  function stop(text, keepFinish) {
    ended = true;
    if (!keepFinish) finishButton.disabled = true;
    if (cancelButton) cancelButton.disabled = true;
    extensionButtons.forEach(function (button) { button.disabled = true; });
    if (cover) cover.hidden = true; // over: no "press I'm signed in" left on the page
    say(text);
  }
  function showExtension(on) {
    extensionOn = on;
    extensionButtons.forEach(function (button) { button.hidden = !on || screenHidden; });
  }
  function screen(shown) {
    screenHidden = !shown;
    if (screenHidden) draw.clearRect(0, 0, canvas.width, canvas.height);
    canvas.hidden = screenHidden;
    if (cover) cover.hidden = !screenHidden;
    showExtension(extensionOn);
  }

  canvas.addEventListener('mousedown', function (event) {
    event.preventDefault();
    canvas.focus();
    pressed = BUTTONS[event.button] || 'left';
    mouse('down', event, pressed);
  });
  canvas.addEventListener('mouseup', function (event) {
    event.preventDefault();
    mouse('up', event, BUTTONS[event.button] || 'left');
    pressed = null;
  });
  window.addEventListener('mouseup', function (event) {
    if (pressed && event.target !== canvas) { mouse('up', event, pressed); pressed = null; }
  });
  canvas.addEventListener('mousemove', function (event) {
    var now = Date.now();
    if (now - lastMove < 50) return;
    lastMove = now;
    mouse('move', event, 'none');
  });
  canvas.addEventListener('wheel', function (event) {
    event.preventDefault();
    var p = spot(event);
    send({ type: 'wheel', x: p.x, y: p.y, dx: Math.max(-2000, Math.min(2000, event.deltaX)), dy: Math.max(-2000, Math.min(2000, event.deltaY)) });
  }, { passive: false });
  canvas.addEventListener('contextmenu', function (event) { event.preventDefault(); });
  canvas.addEventListener('keydown', function (event) {
    if (KEYS.indexOf(event.key) >= 0) {
      event.preventDefault();
      send({ type: 'key', key: event.key, modifiers: modifiers(event) });
      return;
    }
    var shortcut = (event.ctrlKey && !event.altKey) || event.metaKey;
    if (event.key.length === 1 && !shortcut) {
      event.preventDefault();
      sendText(event.key);
    }
  });
  document.addEventListener('paste', function (event) {
    if (document.activeElement !== canvas) return;
    event.preventDefault();
    sendText((event.clipboardData && event.clipboardData.getData('text')) || '');
  });
  var checkTimer = null;
  function checkAnswered() {
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
    if (!ended) finishButton.disabled = false;
  }
  finishButton.addEventListener('click', function () {
    if (finishButton.disabled) return;
    finishButton.disabled = true; // one check at a time; the next status message enables it again
    send({ type: 'finish' });
    say('Checking that you are signed in...');
    checkTimer = setTimeout(checkAnswered, 20000);
  });
  if (cfg.extension) cfg.extension.addEventListener('click', function () { if (!ended) send({ type: 'open_activation' }); });
  if (cfg.back) cfg.back.addEventListener('click', function () { if (!ended) send({ type: 'back_to_sign_in' }); });
  if (cancelButton) {
    cancelButton.addEventListener('click', function () {
      if (cancelButton.disabled) return;
      cancelButton.disabled = true;
      send({ type: 'cancel' });
      say('Cancelling...');
    });
  }

  function show(blob) {
    if (screenHidden) return;
    createImageBitmap(blob).then(function (picture) {
      if (screenHidden) { picture.close(); return; }
      if (canvas.width !== picture.width || canvas.height !== picture.height) {
        canvas.width = picture.width;
        canvas.height = picture.height;
      }
      draw.drawImage(picture, 0, 0);
      picture.close();
    }).catch(function () {});
  }
  function onMessage(event) {
    if (typeof event.data !== 'string') { show(event.data); return; }
    var message;
    try { message = JSON.parse(event.data); } catch (e) { return; }
    if (message.type === 'status') {
      if (message.code === 'BROWSER_READY') showExtension(message.extension_activation === true);
      if (message.code === 'WAITING_FOR_DEVICE' || message.code === 'DEVICE_CONNECTED') showExtension(false);
      say(STATUS[message.code]);
      checkAnswered();
    }
    if (message.type === 'screen') screen(message.shown === true);
    if (message.type === 'page' && message.blocked > blocked) {
      blocked = message.blocked;
      say('That page is not part of the sign-in site, so it was blocked.');
    }
    if (message.type === 'ended') {
      stop(ENDED[message.state] || 'Sign-in ended.');
      if (cfg.onEnded) cfg.onEnded(message.state);
    }
  }
  function again(delay) {
    setTimeout(connect, delay);
  }
  function connect() {
    if (ended) return;
    cfg.ticket(function (url) {
      socket = new WebSocket(url);
      socket.binaryType = 'blob';
      socket.onopen = function () { retryMs = retryFirst; screen(true); };
      socket.onmessage = onMessage;
      socket.onclose = function (event) {
        socket = null;
        if (ended) return;
        var known = cfg.closeWords[event.code];
        if (known) {
          if (known[1] > 0) { say(known[0]); again(known[1]); } else stop(known[0], known[2]);
          return;
        }
        say('Connection lost. Trying again...');
        again(retryMs);
        retryMs = Math.min(retryMs * 2, retryMax);
      };
    }, function (text, delay) {
      if (delay > 0) { say(text); again(delay); } else stop(text);
    });
  }
  connect();
}
`;

/** The staff page's start-up: its ticket comes from the dashboard session (cookie and CSRF). */
const STAFF_BOOT = `(function () {
  'use strict';
  var root = document.getElementById('enroll');
  if (!root) return;
  var id = root.getAttribute('data-enrollment-id') || '';
  var csrf = root.getAttribute('data-csrf') || '';
  dreidasViewer({
    canvas: document.getElementById('enroll-screen'),
    status: document.getElementById('enroll-status'),
    finish: document.getElementById('enroll-finish'),
    extension: document.getElementById('enroll-extension'),
    back: document.getElementById('enroll-sign-in-start'),
    cover: document.getElementById('enroll-cover'),
    statusWords: {
      WAITING_FOR_DEVICE: 'Waiting for the dealership computer. This can take up to a minute.',
      DEVICE_CONNECTED: 'The dealership computer is opening the browser...',
      BROWSER_READY: 'Ready. Click the picture, then type as usual.',
      NOT_SIGNED_IN_YET: 'You are not signed in yet, or a different account is signed in. Finish signing in, then press the button again.',
      SLOW_DOWN: 'Too many clicks or keys at once. Some were skipped. Please slow down.'
    },
    endedWords: {
      COMPLETED: 'Done. The salesperson is signed in, and Meta Lister can now work in this account.',
      CANCELLED: 'Sign-in was cancelled.',
      EXPIRED: 'Sign-in timed out. Start again when the salesperson is ready.',
      FAILED: 'Sign-in did not finish. Start again.'
    },
    closeWords: {
      4001: ['This sign-in is now open in another window.', 0, true],
      4003: ['You are signed out of the dashboard. Sign in again, then reload this page.', 0],
      4005: ['The salesperson is using a remote sign-in link now, so this screen is closed while they sign in. It comes back when they close the link page.', 10000]
    },
    ticket: function (ready, problem) {
      fetch('/admin/enrollments/' + encodeURIComponent(id) + '/ticket', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'csrf=' + encodeURIComponent(csrf)
      }).then(function (res) {
        if (res.ok) {
          return res.json().then(function (data) {
            var scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
            ready(scheme + '//' + location.host + '/admin/enrollments/' + encodeURIComponent(id) + '/view?ticket=' + encodeURIComponent(data.ticket));
          });
        }
        if (res.status !== 409) throw new Error('no ticket');
        // Only this answer means the salesperson's link page has the screen; any other refusal ends the page, as before.
        return res.json().then(function (data) {
          if (!data || data.error !== 'LINK_VIEWER_CONNECTED') throw new Error('no ticket');
          problem('The salesperson is using a remote sign-in link now, so this screen is closed while they sign in. It comes back when they close the link page.', 10000);
        });
      }).catch(function () {
        problem('This sign-in has ended. Reload the page to see what happened.', 0);
      });
    }
  });
})();
`;

const VIEWER_JS = `${VIEWER_CORE}${STAFF_BOOT}`;

/**
 * Mounted in src/cloud/server.ts before plan C's dashboardRoutes. The relay lets a cancel close open sockets at once.
 * The server passes its own logger, so page errors land in the cloud log with everything else.
 */
export function enrollmentPages(
  router: Router,
  cloud: Cloud,
  relay?: EnrollmentRelay,
  logger: Logger = createLogger({ svc: 'cloud', part: 'enrollment-page' }),
): void {
  const signedIn = async (ctx: RouteContext): Promise<Who | null> => {
    const session = await staffSessionFromRequest(cloud, ctx.req);
    return session ? { ...session, csrf: csrfToken(cloud, session.sessionToken) } : null;
  };
  const backTo = (accountId: string) => `/admin/accounts/${encodeURIComponent(accountId)}/enroll`;

  router.get(VIEWER_SCRIPT_PATH, ({ res }) => {
    res.setHeader('x-content-type-options', 'nosniff');
    sendBytes(res, 'text/javascript; charset=utf-8', Buffer.from(VIEWER_JS, 'utf8'));
  });

  router.get('/admin/accounts/:accountId/enroll', async (ctx) => {
    let who: Who | null = null;
    try {
      who = await signedIn(ctx);
      if (!who) return redirect(ctx.res, `/admin/login?next=${encodeURIComponent(ctx.url.pathname)}`);
      const { account, open, last, watchers } = await enrollmentOverview(cloud, who.staff, ctx.params['accountId']!);
      const code = ctx.url.searchParams.get('notice') ?? '';
      const notice = Object.hasOwn(NOTICES, code) ? NOTICES[code]! : '';
      const body = open ? screenBody(account, open, watchers, who.csrf) : startBody(account, last, watchers, who.csrf, notice, cloud.config.facebookSignIn);
      sendEnrollPage(ctx, 200, renderPage({ title: `Sign in ${String(account['display_name'])}`, staff: who.staff, csrf: who.csrf, body }));
    } catch (err) {
      sendProblem(ctx, who, err, logger);
    }
  });

  router.post('/admin/accounts/:accountId/enroll', async (ctx) => {
    let who: Who | null = null;
    try {
      who = await signedIn(ctx);
      if (!who) return redirect(ctx.res, '/admin/login');
      const form = await readForm(ctx.req, 10_000);
      assertCsrf(cloud, who.sessionToken, form.get('csrf'));
      const accountId = ctx.params['accountId']!;
      try {
        await startEnrollment(cloud, who.staff, accountId);
      } catch (err) {
        if (err instanceof HttpError && Object.hasOwn(NOTICES, err.code)) return redirect(ctx.res, `${backTo(accountId)}?notice=${err.code}`);
        throw err;
      }
      redirect(ctx.res, backTo(accountId));
    } catch (err) {
      sendProblem(ctx, who, err, logger);
    }
  });

  router.post('/admin/enrollments/:enrollmentId/ticket', async (ctx) => {
    const who = await signedIn(ctx);
    if (!who) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    const form = await readForm(ctx.req, 10_000);
    assertCsrf(cloud, who.sessionToken, form.get('csrf'));
    const enrollmentId = ctx.params['enrollmentId']!;
    // While the salesperson uses a remote sign-in link, staff do not get the screen; the page asks again later. The
    // same checks as a ticket come first (404 across tenants, 409 ENROLLMENT_OVER), but nothing is written, so a
    // staff ticket already handed out stays as it was.
    if (relay?.hasLinkViewer(enrollmentId)) {
      const session = await cloud.db.one('SELECT tenant_id, state FROM enrollment_sessions WHERE enrollment_id = $1', [enrollmentId]);
      if (!session) throw notFound('NO_SUCH_ENROLLMENT');
      assertTenantAccess(who.staff, session['tenant_id']);
      if (!OPEN_STATES.includes(session['state'])) throw new HttpError(409, 'ENROLLMENT_OVER');
      throw new HttpError(409, 'LINK_VIEWER_CONNECTED');
    }
    sendJson(ctx.res, 200, await issueViewerTicket(cloud, who.staff, enrollmentId));
  });

  router.post('/admin/enrollments/:enrollmentId/cancel', async (ctx) => {
    let who: Who | null = null;
    try {
      who = await signedIn(ctx);
      if (!who) return redirect(ctx.res, '/admin/login');
      const form = await readForm(ctx.req, 10_000);
      assertCsrf(cloud, who.sessionToken, form.get('csrf'));
      const ended = await cancelEnrollment(cloud, who.staff, ctx.params['enrollmentId']!);
      relay?.end(ended);
      redirect(ctx.res, backTo(ended.account_id));
    } catch (err) {
      sendProblem(ctx, who, err, logger);
    }
  });
}
