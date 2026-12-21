import type { IncomingMessage } from 'node:http';
import { HttpError, readForm, sendBytes, sendHtml, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import { ENROLLMENT_KEYS, LIVE_VIEW_QUALITIES, type LiveViewQuality } from '../../shared/protocol.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { listAccounts } from '../services/accounts.js';
import { browserRow, browserRows, canWatch, liveViewHub, type BrowserRow } from '../services/live-view.js';
import { blockerSummary, jobBlockers, noJobsText, type JobBlockers } from './accounts-page.js';
import type { DashboardKit } from './kit.js';
import { listDevices } from './queries.js';
import { badge, esc, renderPage } from './layout.js';
import { assertCsrf, staffSessionFromRequest } from './session.js';
import { ACCOUNT_STATUS_WORDS, JOB_KIND_WORDS, JOB_STATE_WORDS, wordFor } from './words.js';

/*
 * The Browsers page (D44, task liv-2). One tile per account of the dealerships the staff member can see: name, account
 * status, browser running or closed, busy or idle, and the current job. For admins, every running browser on a box that
 * can do live view shows a live thumbnail while the page is open; clicking it opens the full live view. A closed
 * browser shows "Browser closed" and is never launched to show it. Operators see the same page without any picture
 * (they are refused tickets and sockets too; docs/ops/LIVE_VIEW.md).
 *
 * The page needs one script and one WebSocket per picture, so like the sign-in page it sends its own policy, as strict
 * as that allows. The script asks for a ticket per picture (POST /admin/browsers/<account>/live-view, CSRF checked)
 * and opens /admin/live-views/<view>/watch with it; pictures are drawn on a canvas and kept nowhere.
 *
 * Take control (liv-3): on the full view of a box whose worker can be given control, an admin sees "Take control"
 * (POST /admin/browsers/<account>/take-control with the view, CSRF checked). While a job is CLAIMED or SENDING the
 * button is disabled and says it waits for the job to finish. With control, clicks, the wheel, the sign-in viewer's
 * keys and typed or pasted text go to the browser over the view's socket; "Give back" (POST .../give-back) ends it.
 * Watch-only stays the default: nothing is sent before the cloud says the hold is on.
 *
 * An address that only forwards the dashboard (#488; the Netlify front forwards /admin to the Funnel address): the
 * cloud sees another host than the browser shows, so the viewer socket is refused there by the same-host Origin rule
 * (live-view-ws.ts, unchanged). The page names the host the cloud saw (data-cloud-host); where it differs from the
 * browser's, the script asks for no picture and shows a note with a link to the same page on that host. A socket that
 * closes without ever opening says so in the picture itself, not only in the small line below it.
 */

const SCRIPT_PATH = '/admin/assets/live-view.js';

/** A Host header that is a plain host and port, or ''. Only such a host goes into the policy or the page. */
function plainHost(req: IncomingMessage): string {
  const host = req.headers.host ?? '';
  return /^[A-Za-z0-9.:[\]-]+$/.test(host) ? host : '';
}

function pagePolicy(req: IncomingMessage): string {
  const host = plainHost(req);
  const sockets = host ? ` ws://${host} wss://${host}` : '';
  return `default-src 'none'; script-src 'self'; connect-src 'self'${sockets}; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

function sendLivePage(ctx: RouteContext, html: string): void {
  ctx.res.setHeader('content-security-policy', pagePolicy(ctx.req));
  ctx.res.setHeader('x-frame-options', 'DENY');
  ctx.res.setHeader('x-content-type-options', 'nosniff');
  ctx.res.setHeader('referrer-policy', 'same-origin');
  sendHtml(ctx.res, 200, html);
}

const STYLE = `<style>
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.tile{background:#fff;border:1px solid #dde1e7;border-radius:8px;padding:10px}
.tile h2{font-size:1.05em;margin:0 0 4px}.tile p{margin:4px 0}
.picture{display:block;background:#1c2230;border-radius:4px;aspect-ratio:320/225;width:100%;height:auto}
.full{display:block;background:#1c2230;border-radius:4px;max-width:100%;height:auto}
.control{display:flex;gap:8px;align-items:center;margin:6px 0}
.closed{display:flex;align-items:center;justify-content:center;background:#e7eaf0;border-radius:4px;aspect-ratio:320/225;color:#5a6270}
.controls{background:#fff;border:2px solid #7851A9;border-radius:8px;padding:10px 12px;margin:10px 0}
.controls button{font-size:1.05em;padding:9px 18px;font-weight:600}.controls p{margin:4px 0}
.elsewhere{background:#fff4e5;border:2px solid #d98a1c;border-radius:8px;padding:10px 12px;margin:10px 0}
</style>`;

/** Shown by the script only where the browser's host differs from the one the cloud saw (#488). */
const ELSEWHERE_NOTE = `<p class="elsewhere" data-live-elsewhere hidden><strong>Live pictures and Take control do not work on this address.</strong> This address passes the dashboard on to the cloud, and the live picture needs a direct connection to it. Open this page on the cloud's own address: <a data-live-direct href="/admin/browsers">the direct address</a>. You sign in there separately.</p>`;

function browserBadge(row: BrowserRow): string {
  if (row.browser === 'RUNNING') return badge('Browser running', 'good');
  if (row.browser === 'CRASHED') return badge('Browser crashed', 'bad');
  return badge('Browser closed', 'plain');
}

/** The box as its own badge (dsh-4): online, offline, or never connected (no heartbeat ever arrived). */
function boxBadge(row: BrowserRow, neverSeen: ReadonlySet<string>): string {
  if (row.online) return badge('Box online', 'good');
  if (neverSeen.has(row.deviceId)) return badge('Box never connected', 'warn');
  return badge('Box offline', 'bad');
}

/** The badges of a tile and of the full view: account, browser, box, working or idle. */
function stateBadges(row: BrowserRow, neverSeen: ReadonlySet<string>): string {
  return `${badge(wordFor(ACCOUNT_STATUS_WORDS, row.status))} ${browserBadge(row)} ${boxBadge(row, neverSeen)} ${row.busy ? badge('Working', 'warn') : badge('Idle')}`;
}

/** What the tiles need besides the rows: the boxes that never connected, and why Ready accounts get no job. */
async function tileFacts(cloud: Cloud, staff: StaffPrincipal): Promise<{ neverSeen: Set<string>; blockers: JobBlockers }> {
  const devices = await listDevices(cloud, staff);
  const neverSeen = new Set(devices.filter((d) => d['last_seen_at'] === null || d['last_seen_at'] === undefined).map((d) => String(d['device_id'])));
  return { neverSeen, blockers: await jobBlockers(cloud, staff, await listAccounts(cloud, staff)) };
}

function jobText(row: BrowserRow): string {
  if (!row.job) return 'No job right now';
  return `${esc(wordFor(JOB_KIND_WORDS, row.job.kind))}: ${esc(wordFor(JOB_STATE_WORDS, row.job.state))}`;
}

/** The picture area of a tile or the full view: a canvas, or the plain reason there is none. */
function picture(row: BrowserRow, admin: boolean, quality: LiveViewQuality): string {
  if (!admin) return '';
  if (row.browser !== 'RUNNING') return `<p class="closed">${row.browser === 'CRASHED' ? 'Browser crashed' : 'Browser closed'}</p>`;
  if (!row.capable) return '<p class="closed">This box cannot show live pictures yet (its worker needs an update).</p>';
  const id = esc(row.accountId);
  const size = quality === 'full' ? 'width="1280" height="900" class="full"' : 'width="320" height="225" class="picture"';
  return `<canvas data-live-account="${id}" data-quality="${quality}" ${size}></canvas><p><small data-live-status="${id}">Connecting...</small></p>`;
}

function tile(row: BrowserRow, admin: boolean, facts: { neverSeen: Set<string>; blockers: JobBlockers }): string {
  const id = esc(row.accountId);
  const pic = picture(row, admin, 'thumbnail');
  const linked = admin && row.browser === 'RUNNING' && row.capable ? `<a href="/admin/browsers/${encodeURIComponent(row.accountId)}" title="Open the full live view">${pic}</a>` : pic;
  return `<div class="tile" data-account-row="${id}">
<h2>${esc(row.displayName)}</h2>
<p><small>${esc(row.dealershipName)} · ${esc(row.deviceName)}</small></p>
<p>${stateBadges(row, facts.neverSeen)}</p>
<p>${jobText(row)}</p>${facts.blockers.reasons.has(row.accountId) ? `\n<p>${noJobsText(facts.blockers, row.accountId)}</p>` : ''}
${linked}
</div>`;
}

/** The take-control buttons of the full view, or nothing when this browser cannot be controlled. */
function controlPanel(row: BrowserRow, staffUserId: string): string {
  if (row.browser !== 'RUNNING' || !row.capable || !row.controlCapable) return '';
  const id = esc(row.accountId);
  const mine = row.control?.staffUserId === staffUserId;
  const other = row.control !== null && !mine;
  const take = row.busy
    ? '<button type="button" data-take-control disabled>Take control: waits for the job to finish</button>'
    : `<button type="button" data-take-control${other ? ' disabled' : ''}>Take control</button>`;
  const words = other ? 'Another admin has control of this browser.' : mine ? 'You have control of this browser. Reconnecting...' : '';
  return `<div class="control" data-control-account="${id}">${take}<button type="button" data-give-back${mine ? '' : ' hidden'}>Give back</button><small data-control-status>${words}</small></div>`;
}

/** Why the full view has no Take control button (the same conditions controlPanel checks). */
function noControlReason(row: BrowserRow): string {
  if (row.browser !== 'RUNNING') return 'Take control needs a running browser; a closed browser is not started from here.';
  return 'Take control is not available on this box yet (its worker needs an update).';
}

function scriptTag(csrf: string, req: IncomingMessage): string {
  const host = plainHost(req);
  return `<div id="live-config" data-csrf="${esc(csrf)}"${host ? ` data-cloud-host="${esc(host)}"` : ''} hidden></div><script src="${SCRIPT_PATH}" defer></script>`;
}

function parseQuality(value: unknown): LiveViewQuality {
  if (typeof value === 'string' && (LIVE_VIEW_QUALITIES as readonly string[]).includes(value)) return value as LiveViewQuality;
  throw new HttpError(400, 'INVALID_INPUT', 'quality must be thumbnail or full');
}

export function registerBrowserPages(kit: DashboardKit, router: Router, cloud: Cloud): void {
  router.get(SCRIPT_PATH, ({ res }) => {
    res.setHeader('x-content-type-options', 'nosniff');
    sendBytes(res, 'text/javascript; charset=utf-8', Buffer.from(LIVE_VIEW_JS, 'utf8'));
  });

  kit.page('/admin/browsers', async (ctx, who) => {
    const admin = canWatch(who.staff);
    const rows = await browserRows(cloud, who.staff);
    const intro = admin
      ? '<p>Every salesperson\'s browser on the dealership boxes. A running browser shows a live picture while this page is open; click it for the full view. Watching never touches the browser, and every view is recorded in the audit log.</p>'
      : '<p>Every salesperson\'s browser on the dealership boxes. Live pictures are for admins only.</p>';
    const facts = await tileFacts(cloud, who.staff);
    const body = `${STYLE}${intro}${admin ? ELSEWHERE_NOTE : ''}${blockerSummary(facts.blockers)}${rows.length === 0 ? '<p>No accounts yet.</p>' : `<div class="tiles">${rows.map((row) => tile(row, admin, facts)).join('')}</div>`}${admin ? scriptTag(who.csrf, ctx.req) : ''}`;
    sendLivePage(ctx, renderPage({ title: 'Browsers', staff: who.staff, csrf: who.csrf, body, platformStatus: who.platformStatus, replyCount: who.replyCount }));
  });

  kit.page('/admin/browsers/:accountId', async (ctx, who) => {
    if (!canWatch(who.staff)) throw new HttpError(403, 'LIVE_VIEW_ADMINS_ONLY', 'Live pictures are for admins only.');
    const row = await browserRow(cloud, who.staff, ctx.params['accountId']!);
    const facts = await tileFacts(cloud, who.staff);
    const body = `${STYLE}<p><a href="/admin/browsers">Back to Browsers</a></p>${ELSEWHERE_NOTE}
<p>${stateBadges(row, facts.neverSeen)} ${jobText(row)}</p>${facts.blockers.reasons.has(row.accountId) ? `\n<p>${noJobsText(facts.blockers, row.accountId)}</p>` : ''}
<div class="controls">${controlPanel(row, who.staff.userId) || `<p><strong>${esc(noControlReason(row))}</strong></p>`}
${row.screenCapable ? '<p><small data-testid="whole-screen-note">This is the whole browser window on the box: tabs, address bar and Chrome\'s own messages. With control you can use all of it, not only Facebook pages.</small></p>\n' : ''}<p><small data-testid="watch-only-note">Watch-only until you take control: nothing you do here reaches the browser. Take control to click and type in it; Give back hands it back to Meta Lister. A view ends after 30 minutes; reload to keep watching. Control ends on Give back, after 10 minutes without input or after 30 minutes, and is recorded in the audit log.</small></p></div>
${picture(row, true, 'full')}${scriptTag(who.csrf, ctx.req)}`;
    sendLivePage(ctx, renderPage({ title: `Browser of ${row.displayName}`, staff: who.staff, csrf: who.csrf, body, platformStatus: who.platformStatus, replyCount: who.replyCount }));
  });

  // JSON for the page's script: a ticket for one picture, or why there is none. Errors are JSON from the server.
  router.post('/admin/browsers/:accountId/live-view', async (ctx) => {
    const session = await staffSessionFromRequest(cloud, ctx.req);
    if (!session) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    const form = await readForm(ctx.req, 10_000);
    assertCsrf(cloud, session.sessionToken, form.get('csrf'));
    const hub = liveViewHub(cloud);
    if (!hub) throw new HttpError(503, 'LIVE_VIEW_NOT_RUNNING');
    sendJson(ctx.res, 200, await hub.request(session.staff, ctx.params['accountId']!, parseQuality(form.get('quality'))));
  });

  // Take control from the admin's own open full view (view_id), and Give back. JSON; refusals are JSON errors.
  router.post('/admin/browsers/:accountId/take-control', async (ctx) => {
    const session = await staffSessionFromRequest(cloud, ctx.req);
    if (!session) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    const form = await readForm(ctx.req, 10_000);
    assertCsrf(cloud, session.sessionToken, form.get('csrf'));
    const hub = liveViewHub(cloud);
    if (!hub) throw new HttpError(503, 'LIVE_VIEW_NOT_RUNNING');
    const viewId = form.get('view_id');
    if (typeof viewId !== 'string' || !/^lv_[A-Za-z0-9]{1,60}$/.test(viewId)) throw new HttpError(400, 'INVALID_INPUT', 'view_id is required');
    sendJson(ctx.res, 200, await hub.takeControl(session.staff, ctx.params['accountId']!, viewId));
  });

  router.post('/admin/browsers/:accountId/give-back', async (ctx) => {
    const session = await staffSessionFromRequest(cloud, ctx.req);
    if (!session) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    const form = await readForm(ctx.req, 10_000);
    assertCsrf(cloud, session.sessionToken, form.get('csrf'));
    const hub = liveViewHub(cloud);
    if (!hub) throw new HttpError(503, 'LIVE_VIEW_NOT_RUNNING');
    sendJson(ctx.res, 200, await hub.giveBack(session.staff, ctx.params['accountId']!));
  });
}

/**
 * The page's script: one ticket and one socket per canvas; pictures are drawn and dropped. Input is sent only on the
 * full view, only after the cloud says this admin holds the account (control ON), and stops at once when it is OFF.
 */
const LIVE_VIEW_JS = `(function () {
  'use strict';
  var config = document.getElementById('live-config');
  if (!config) return;
  var csrf = config.getAttribute('data-csrf') || '';
  var sockets = [];
  var WORDS = {
    WAITING_FOR_BROWSER: 'Waiting for the box...',
    WATCHING: 'Live',
    BROWSER_CLOSED: 'Browser closed',
    MAX_DURATION: 'Stopped after 30 minutes. Reload to keep watching.',
    DEVICE_TIMEOUT: 'The box did not answer. Reload to try again.',
    SIGNED_OUT: 'Signed out.',
    STREAM_CLOSED: 'The box stopped the picture. Reload to try again.',
    NEVER_OPENED: 'Could not connect to the picture from this address. Reload to try again.',
    ELSEWHERE: 'No live picture on this address: see the note at the top of the page.',
    ELSEWHERE_CONTROL: 'Take control works only on the direct address (see the note at the top of the page).'
  };
  var CONTROL_OFF = {
    GIVE_BACK: 'Given back. Watch-only again.',
    IDLE: 'Control ended after 10 minutes without input. Watch-only again.',
    MAX_DURATION: 'Control ended after 30 minutes. Watch-only again.',
    MOVED: 'Control moved to another window of yours.'
  };
  var CONTROL_ERRORS = {
    TAKE_CONTROL_JOB_RUNNING: 'Waits for the job to finish. Try again when it is done.',
    TAKE_CONTROL_HELD: 'Another admin has control of this browser.',
    TAKE_CONTROL_NEEDS_FULL_VIEW: 'Wait until the picture is live, then try again.',
    TAKE_CONTROL_UNSUPPORTED: 'This box cannot be given control yet (its worker needs an update).',
    TAKE_CONTROL_ADMINS_ONLY: 'Take control is for admins only.'
  };
  var KEYS = ${JSON.stringify(ENROLLMENT_KEYS)};
  var BUTTONS = ['left', 'middle', 'right'];
  function post(path, fields) {
    var body = new URLSearchParams();
    body.set('csrf', csrf);
    for (var key in fields) body.set(key, fields[key]);
    return fetch(path, { method: 'POST', credentials: 'same-origin', body: body })
      .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data || {} }; }); });
  }
  /** Take control on the full view: buttons, the cloud's control messages, and input only while control is on. */
  function controller(account, canvas, socket, viewId) {
    var panel = document.querySelector('[data-control-account="' + account + '"]');
    if (!panel) return function () { return false; };
    var take = panel.querySelector('[data-take-control]');
    var give = panel.querySelector('[data-give-back]');
    var line = panel.querySelector('[data-control-status]');
    var on = false;
    var blank = false;
    var lastMove = 0;
    var pressed = null;
    var draw = canvas.getContext('2d');
    function say(text) { if (line) line.textContent = text; }
    function send(message) { if (on && !blank && socket.readyState === 1) socket.send(JSON.stringify(message)); }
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
    function showBlank() {
      draw.fillStyle = '#1c2230';
      draw.fillRect(0, 0, canvas.width, canvas.height);
    }
    function setOn(value) {
      on = value;
      pressed = null;
      if (take) take.hidden = value;
      if (give) give.hidden = !value;
      if (value) { canvas.tabIndex = 0; canvas.focus(); } else { canvas.removeAttribute('tabindex'); }
    }
    if (take) take.addEventListener('click', function () {
      if (take.disabled) return;
      take.disabled = true;
      say('Taking control...');
      post('/admin/browsers/' + encodeURIComponent(account) + '/take-control', { view_id: viewId })
        .then(function (answer) {
          if (answer.status !== 200) { take.disabled = answer.data.error === 'TAKE_CONTROL_HELD'; say(CONTROL_ERRORS[answer.data.error] || 'Could not take control (' + (answer.data.error || answer.status) + ').'); }
        })
        .catch(function () { take.disabled = false; say('Could not take control. Try again.'); });
    });
    if (give) give.addEventListener('click', function () {
      give.disabled = true;
      post('/admin/browsers/' + encodeURIComponent(account) + '/give-back', {})
        .then(function () { give.disabled = false; })
        .catch(function () { give.disabled = false; say('Could not give back. Try again.'); });
    });
    canvas.addEventListener('mousedown', function (event) {
      if (!on) return;
      event.preventDefault();
      canvas.focus();
      pressed = BUTTONS[event.button] || 'left';
      mouse('down', event, pressed);
    });
    canvas.addEventListener('mouseup', function (event) {
      if (!on) return;
      event.preventDefault();
      mouse('up', event, BUTTONS[event.button] || 'left');
      pressed = null;
    });
    window.addEventListener('mouseup', function (event) {
      if (on && pressed && event.target !== canvas) { mouse('up', event, pressed); pressed = null; }
    });
    canvas.addEventListener('mousemove', function (event) {
      if (!on) return;
      var now = Date.now();
      if (now - lastMove < 50) return;
      lastMove = now;
      mouse('move', event, 'none');
    });
    canvas.addEventListener('wheel', function (event) {
      if (!on) return;
      event.preventDefault();
      var p = spot(event);
      send({ type: 'wheel', x: p.x, y: p.y, dx: Math.max(-2000, Math.min(2000, event.deltaX)), dy: Math.max(-2000, Math.min(2000, event.deltaY)) });
    }, { passive: false });
    canvas.addEventListener('contextmenu', function (event) { if (on) event.preventDefault(); });
    canvas.addEventListener('keydown', function (event) {
      if (!on) return;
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
      if (!on || document.activeElement !== canvas) return;
      event.preventDefault();
      sendText((event.clipboardData && event.clipboardData.getData('text')) || '');
    });
    /** One control message from the cloud; true when it was one. */
    return function (message) {
      if (message.type === 'control') {
        if (message.state === 'ON') { setOn(true); say('You have control. It ends after ' + Math.round(message.idle_seconds / 60) + ' minutes without input, or at ' + new Date(message.expires_at).toLocaleTimeString() + '.'); }
        if (message.state === 'OFF') { setOn(false); blank = false; if (take) take.disabled = false; say(CONTROL_OFF[message.reason] || 'Control ended. Watch-only again.'); }
        if (message.state === 'HELD_BY_OTHER') { if (take) take.disabled = true; say(CONTROL_ERRORS.TAKE_CONTROL_HELD); }
        return true;
      }
      if (message.type === 'control_browser') {
        blank = message.active && message.blank;
        if (blank) { showBlank(); say('Not on a Facebook page: the picture is blank and input waits.'); }
        else if (message.active) say('You have control.');
        else if (message.reason === 'BUSY') say('Waits for the job to finish; control starts when it is done.');
        else if (message.reason === 'NOT_FULL_VIEW') say('Control needs the full view.');
        return true;
      }
      return false;
    };
  }
  function start(canvas) {
    var account = canvas.getAttribute('data-live-account');
    var quality = canvas.getAttribute('data-quality') === 'full' ? 'full' : 'thumbnail';
    var status = document.querySelector('[data-live-status="' + account + '"]');
    var draw = canvas.getContext('2d');
    function say(text) { if (status) status.textContent = text; }
    var body = new URLSearchParams();
    body.set('csrf', csrf);
    body.set('quality', quality);
    fetch('/admin/browsers/' + encodeURIComponent(account) + '/live-view', { method: 'POST', credentials: 'same-origin', body: body })
      .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
      .then(function (answer) {
        var data = answer.data || {};
        if (answer.status === 429) return say(data.error === 'LIVE_VIEW_BOX_LIMIT' ? 'This box shows as many pictures as it may. Try again later.' : 'You have as many pictures open as you may.');
        if (answer.status !== 200) return say('No picture (' + (data.error || answer.status) + ').');
        if (data.state === 'closed') return say('Browser closed');
        if (data.state === 'unsupported') return say('This box cannot show live pictures yet.');
        var scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
        var socket = new WebSocket(scheme + '//' + location.host + '/admin/live-views/' + encodeURIComponent(data.view_id) + '/watch?ticket=' + encodeURIComponent(data.ticket));
        socket.binaryType = 'blob';
        sockets.push(socket);
        var ended = false;
        var opened = false;
        socket.onopen = function () { opened = true; };
        var control = quality === 'full' ? controller(account, canvas, socket, data.view_id) : function () { return false; };
        socket.onmessage = function (event) {
          if (typeof event.data !== 'string') {
            createImageBitmap(event.data).then(function (pic) {
              if (canvas.width !== pic.width || canvas.height !== pic.height) { canvas.width = pic.width; canvas.height = pic.height; }
              draw.drawImage(pic, 0, 0);
              pic.close();
            }).catch(function () {});
            return;
          }
          var message;
          try { message = JSON.parse(event.data); } catch (e) { return; }
          if (control(message)) return;
          if (message.type === 'status') say(WORDS[message.code] || message.code);
          if (message.type === 'page') say(message.present ? 'Live' : 'No page open in this browser');
          if (message.type === 'ended') { ended = true; say(WORDS[message.reason] || 'The picture stopped. Reload to try again.'); }
        };
        socket.onclose = function (event) {
          if (ended) return;
          if (event.code === 4003) return say(WORDS.SIGNED_OUT);
          if (!opened) { say(WORDS.NEVER_OPENED); paint(canvas, 'Could not connect to the picture.'); return; }
          say('The picture stopped. Reload to try again.');
        };
      })
      .catch(function () { say('No picture. Reload to try again.'); });
  }
  /** Words in the picture itself, so an empty box always says why (#488). */
  function paint(canvas, text) {
    var draw = canvas.getContext('2d');
    draw.fillStyle = '#1c2230';
    draw.fillRect(0, 0, canvas.width, canvas.height);
    draw.fillStyle = '#ffffff';
    draw.font = Math.max(12, Math.round(canvas.width / 40)) + 'px sans-serif';
    draw.fillText(text, 12, Math.max(24, Math.round(canvas.height / 2)), canvas.width - 24);
  }
  /**
   * The page came through an address that forwards the dashboard (#488): the cloud saw another host than this
   * browser shows, so the picture socket would be refused. Ask for no picture; show the note with a link to the same
   * page on the host the cloud saw, and turn Take control off with the reason.
   */
  function elsewhere(host, canvases) {
    var note = document.querySelector('[data-live-elsewhere]');
    var link = note ? note.querySelector('[data-live-direct]') : null;
    if (link) {
      link.href = location.protocol + '//' + host + location.pathname;
      link.textContent = host + location.pathname;
    }
    if (note) note.hidden = false;
    for (var i = 0; i < canvases.length; i++) {
      canvases[i].hidden = true;
      var status = document.querySelector('[data-live-status="' + canvases[i].getAttribute('data-live-account') + '"]');
      if (status) status.textContent = WORDS.ELSEWHERE;
    }
    var takes = document.querySelectorAll('[data-take-control]');
    for (var j = 0; j < takes.length; j++) takes[j].disabled = true;
    var lines = document.querySelectorAll('[data-control-status]');
    for (var k = 0; k < lines.length; k++) lines[k].textContent = WORDS.ELSEWHERE_CONTROL;
  }
  var canvases = document.querySelectorAll('canvas[data-live-account]');
  var cloudHost = (config.getAttribute('data-cloud-host') || '').toLowerCase();
  var here = String(location.host || '').toLowerCase();
  if (cloudHost && here && cloudHost !== here) return elsewhere(cloudHost, canvases);
  for (var i = 0; i < canvases.length; i++) start(canvases[i]);
  window.addEventListener('pagehide', function () {
    for (var j = 0; j < sockets.length; j++) { try { sockets[j].close(1000); } catch (e) {} }
  });
})();
`;
