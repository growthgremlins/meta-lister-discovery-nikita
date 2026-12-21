import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomToken } from '../../shared/crypto.js';
import { HttpError, isLoopbackHost, readJson, redirect, sendHtml, sendJson } from '../../shared/http.js';
import type { Logger } from '../../shared/log.js';
import { TokenBucket } from '../../shared/rate-limit.js';
import type { Cloud } from '../context.js';
import { openSignInInvite, startFromInvite } from '../services/sign-in-invites.js';
import { redeemSignInLink, type RemoteSignInSettings } from '../services/sign-in-links.js';
import { EXTENSION_BUTTONS, VIEWER_CORE } from './enroll-page.js';
import { esc } from './layout.js';
import { SIGNED_IN_SCREEN } from './words.js';

/*
 * The salesperson's remote sign-in page (task sgn-2). Everything lives under /remote-sign-in/, so a reverse proxy or
 * tunnel can expose this path and nothing else:
 *   GET  /remote-sign-in/          the page (script and styles inline, allowed by a per-response nonce)
 *   POST /remote-sign-in/redeem    {token, binding?} -> {ticket, binding?, label}; one same answer for every bad link
 *   WS   /remote-sign-in/ws        handled by the relay (src/cloud/api/enrollment-ws.ts)
 *   POST /remote-sign-in/invite/open   {invite, binding?} -> {label, open, binding?}; a standing invite (sgn-4)
 *   POST /remote-sign-in/invite/start  {invite, binding} -> {link} (a session link bound to this browser) or 409 {error}
 * The page shows the live screen of ONE account and its label, nothing else: no menu, no staff or dealership data.
 * The link's secret sits in the URL fragment, which browsers never send to a server; the page reads it, clears it from
 * the address bar and keeps it in sessionStorage for reconnects. Nothing here logs a secret or typed text.
 * An invite's binding secret (sgn-6) is also kept in localStorage, so the invite opens again in a new tab or after a
 * browser restart in the same browser profile; it is filed under a short fingerprint of the invite, never the invite.
 * An invite opens in any browser (owner decision D51, sgn-8): whenever the cloud answers with a binding, it replaces the
 * one the page had, and the latest browser to open the invite is the one whose Start and Continue work.
 */

const PAGE_PATH = '/remote-sign-in/';
const REDEEM_PATH = '/remote-sign-in/redeem';
const WS_PATH = '/remote-sign-in/ws';
/** Standing invites (sgn-4): open (gives this browser the current binding, sgn-8) and Start. One prefix, which the CSP allows. */
const INVITE_PATH = '/remote-sign-in/invite/';
const INVITE_OPEN_PATH = '/remote-sign-in/invite/open';
const INVITE_START_PATH = '/remote-sign-in/invite/start';
/** About ten tries a minute, per client address and for everyone together. */
const TRIES_PER_SECOND = 10 / 60;
const TRIES_BURST = 10;
const MAX_TRACKED_ADDRESSES = 10_000;
const REFUSAL_LOG_EVERY_MS = 10_000;

/**
 * The page's start-up. A session link (#<secret>) starts the live screen at once: its ticket comes from the link (and,
 * after the first use, the binding secret). A standing invite (#invite.<secret>, sgn-4) first opens the invite, shows a
 * Start button, and Start gives a session link already bound to this browser; from there it is the link's own path.
 * The latest browser to open an invite holds it (sgn-8): a binding the open answer returns always replaces the stored one.
 */
const LINK_BOOT = `(function () {
  'use strict';
  var KEY_TOKEN = 'dreidas-remote-sign-in-link';
  var KEY_BINDING = 'dreidas-remote-sign-in-binding';
  var KEY_INVITE = 'dreidas-remote-sign-in-invite';
  var KEY_INVITE_BINDING = 'dreidas-remote-sign-in-invite-binding';
  var KEY_SHELF = 'dreidas-remote-sign-in-invite-bindings';
  var SHELF_MAX = 5;
  var INVITE_PREFIX = 'invite.';
  var memory = {};
  function load(key) { try { return sessionStorage.getItem(key) || memory[key] || ''; } catch (e) { return memory[key] || ''; } }
  function keep(key, value) { memory[key] = value; try { sessionStorage.setItem(key, value); } catch (e) {} }
  function drop(keys) { keys.forEach(function (key) { delete memory[key]; try { sessionStorage.removeItem(key); } catch (e) {} }); }
  function forgetLink() { drop([KEY_TOKEN, KEY_BINDING]); }
  function forget() { drop([KEY_TOKEN, KEY_BINDING, KEY_INVITE, KEY_INVITE_BINDING]); }
  /*
   * The browser's shelf of invite bindings (sgn-6): localStorage, {fingerprint: {b: binding, t: time}}, at most 5, the
   * oldest dropped. Only invites use it; a session link stays in its tab. Without localStorage it is simply empty.
   */
  function shelf() {
    try {
      var all = JSON.parse(localStorage.getItem(KEY_SHELF) || '{}');
      return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    } catch (e) { return {}; }
  }
  function putShelf(all) {
    var names = Object.keys(all).sort(function (a, b) { return (Number(all[a] && all[a].t) || 0) - (Number(all[b] && all[b].t) || 0); });
    while (names.length > SHELF_MAX) delete all[names.shift()];
    try { if (names.length) localStorage.setItem(KEY_SHELF, JSON.stringify(all)); else localStorage.removeItem(KEY_SHELF); } catch (e) {}
  }
  function fingerprint(secret) {
    try {
      return crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)).then(function (hash) {
        return Array.prototype.map.call(new Uint8Array(hash).slice(0, 8), function (n) { return (n < 16 ? '0' : '') + n.toString(16); }).join('');
      }, function () { return ''; });
    } catch (e) { return Promise.resolve(''); }
  }
  var inviteFingerprint = '';
  function shelved() { var entry = inviteFingerprint ? shelf()[inviteFingerprint] : null; return entry && typeof entry.b === 'string' ? entry.b : ''; }
  function shelve(binding) {
    if (!inviteFingerprint || !binding) return;
    var all = shelf();
    all[inviteFingerprint] = { b: binding, t: Date.now() };
    putShelf(all);
  }
  function unshelve() {
    if (!inviteFingerprint) return;
    var all = shelf();
    if (!all[inviteFingerprint]) return;
    delete all[inviteFingerprint];
    putShelf(all);
  }
  var fromAddress = location.hash.length > 1 ? location.hash.slice(1) : '';
  if (fromAddress) {
    if (fromAddress.indexOf(INVITE_PREFIX) === 0) {
      var invite = fromAddress.slice(INVITE_PREFIX.length);
      if (invite !== load(KEY_INVITE)) { forget(); keep(KEY_INVITE, invite); }
    } else if (fromAddress !== load(KEY_TOKEN) || load(KEY_INVITE)) {
      forget(); keep(KEY_TOKEN, fromAddress);
    }
    history.replaceState(null, '', location.pathname);
  }
  var inviteMode = Boolean(load(KEY_INVITE));
  var label = document.getElementById('link-account');
  var labelSep = document.getElementById('link-account-sep');
  function showLabel(text) { label.textContent = text; labelSep.hidden = !text; }
  var statusLine = document.getElementById('link-status');
  var live = document.getElementById('link-live');
  var startBox = document.getElementById('invite-start');
  var startButton = document.getElementById('invite-start-button');
  var NOT_VALID = 'This link does not work. It may have expired or been turned off. Ask the dealership for a new link.';
  var TAKEN_OVER = 'This link was opened in another browser or tab since, or it has ended. Reload this page to use it here.';
  var TOO_MANY = 'Too many tries. Wait a minute, then try again.';
  var START_WORDS = {
    DEVICE_OFFLINE: 'The dealership device is offline right now, so sign-in cannot start. Your link still works: try again later.',
    SIGN_IN_OPEN: 'A sign-in is already open for this account at the dealership. Your link still works: try again in a few minutes.',
    ACCOUNT_BUSY: 'The dealership device is working in this account right now. Your link still works: try again in a few minutes.',
    START_LIMIT: 'This link was started too many times today. Try again tomorrow, or ask the dealership for help.',
    CANNOT_START: 'Sign-in cannot start for this account right now. Your link still works; ask the dealership if this keeps happening.'
  };
  function say(text) { statusLine.textContent = text; }
  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  }
  function viewer() {
    startBox.hidden = true;
    live.hidden = false;
    var again = inviteMode ? 'Reload this page to start again.' : 'Ask the dealership for a new link.';
    dreidasViewer({
      canvas: document.getElementById('link-screen'),
      status: statusLine,
      finish: document.getElementById('link-finish'),
      extension: document.getElementById('link-extension'),
      back: document.getElementById('link-sign-in-start'),
      cover: document.getElementById('link-cover'),
      cancel: document.getElementById('link-cancel'),
      statusWords: {
        WAITING_FOR_DEVICE: 'Waiting for the dealership device. This can take up to a minute.',
        DEVICE_CONNECTED: 'The dealership device is opening the browser...',
        BROWSER_READY: 'Ready. Click the picture, then type as usual.',
        NOT_SIGNED_IN_YET: 'You are not signed in yet, or a different account is signed in. Finish signing in, then press the button again.',
        SLOW_DOWN: 'Too many clicks or keys at once. Some were skipped. Please slow down.'
      },
      endedWords: {
        COMPLETED: 'Done. You are signed in. You can close this page.',
        CANCELLED: 'Sign-in was cancelled. ' + (inviteMode ? again : 'You can close this page.'),
        EXPIRED: 'Sign-in timed out. ' + again,
        FAILED: 'Sign-in did not finish. ' + again
      },
      closeWords: {
        4001: ['This sign-in is now open in another tab.', 0],
        4004: [inviteMode ? 'This screen has closed. Reload this page to try again.' : 'This link has ended. Ask the dealership for a new link if you still need to sign in.', 0]
      },
      retryMaxMs: 30000,
      onEnded: function (state) { if (inviteMode && state !== 'COMPLETED') forgetLink(); else { unshelve(); forget(); } },
      ticket: function (ready, problem) {
        var token = load(KEY_TOKEN);
        if (!token) { problem(inviteMode ? 'This screen has closed. Reload this page to try again.' : 'Open the full link you were sent. This page does not work without it.', 0); return; }
        var body = { token: token };
        var binding = load(KEY_BINDING);
        if (binding) body.binding = binding;
        post('/remote-sign-in/redeem', body).then(function (res) {
          if (res.status === 429) { problem('Too many tries. Wait a minute; the page tries again by itself.', 60000); return; }
          if (!res.ok) {
            if (inviteMode) { forgetLink(); problem('This sign-in has ended. Reload this page to start again.', 0); return; }
            forget(); live.hidden = true; problem(NOT_VALID, 0); return;
          }
          return res.json().then(function (data) {
            if (data.binding) keep(KEY_BINDING, data.binding);
            if (data.label) showLabel(data.label);
            var scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
            ready(scheme + '//' + location.host + '/remote-sign-in/ws?ticket=' + encodeURIComponent(data.ticket));
          });
        }).catch(function () {
          problem('Could not reach the dealership device. Trying again...', 5000);
        });
      }
    });
  }
  if (!inviteMode) {
    if (load(KEY_TOKEN)) viewer(); else say('Open the full link you were sent. This page does not work without it.');
    return;
  }
  startButton.addEventListener('click', function () {
    if (startButton.disabled) return;
    startButton.disabled = true;
    say('Starting...');
    post('/remote-sign-in/invite/start', { invite: load(KEY_INVITE), binding: load(KEY_INVITE_BINDING) }).then(function (res) {
      if (res.status === 429) { say(TOO_MANY); startButton.disabled = false; return; }
      return res.json().then(function (data) {
        if (res.ok && data.link) { forgetLink(); keep(KEY_TOKEN, data.link); keep(KEY_BINDING, load(KEY_INVITE_BINDING)); viewer(); return; }
        if (res.status === 409 && START_WORDS[data.error]) { say(START_WORDS[data.error]); startButton.disabled = false; return; }
        // Refused: another browser may have opened the invite since (sgn-8). The tab keeps the invite and drops the old
        // binding, so a reload opens it again with a new binding (or says it does not work, if it has ended).
        if (res.status === 404) { unshelve(); drop([KEY_INVITE_BINDING]); startBox.hidden = true; say(TAKEN_OVER); return; }
        forget(); startBox.hidden = true; say(NOT_VALID);
      });
    }).catch(function () { say('Could not reach the dealership. Try again.'); startButton.disabled = false; });
  });
  // The binding this tab kept (sgn-4) wins and is copied to the browser's shelf; else the shelf's, for a new tab (sgn-6).
  // Either may be outdated (another browser opened the invite since): the open answer then brings a new one (sgn-8).
  fingerprint(load(KEY_INVITE)).then(function (found) {
    inviteFingerprint = found;
    var fromTab = load(KEY_INVITE_BINDING);
    if (fromTab) { if (fromTab !== shelved()) shelve(fromTab); }
    else if (shelved()) keep(KEY_INVITE_BINDING, shelved());
    var opening = { invite: load(KEY_INVITE) };
    if (load(KEY_INVITE_BINDING)) opening.binding = load(KEY_INVITE_BINDING);
    return post('/remote-sign-in/invite/open', opening);
  }).then(function (res) {
    if (res.status === 429) { say(TOO_MANY + ' Then reload this page.'); return; }
    if (!res.ok) { if (res.status === 404) unshelve(); forget(); say(NOT_VALID); return; }
    return res.json().then(function (data) {
      if (data.binding) keep(KEY_INVITE_BINDING, data.binding); // a returned binding always replaces the one sent (sgn-8)
      shelve(load(KEY_INVITE_BINDING)); // newest first: a binding in use is the last one dropped
      if (data.label) showLabel(data.label);
      startButton.textContent = data.open ? 'Continue sign-in' : 'Start sign-in';
      startButton.disabled = false;
      startBox.hidden = false;
      say(data.open ? 'Your sign-in is still open. Press Continue to see it.' : 'Press Start when you are ready to sign in.');
    });
  }).catch(function () { say('Could not reach the dealership. Reload this page to try again.'); });
})();
`;

/** Simple product styling (sgn-5b). The dashboard's purple (layout.ts ACCENT); nonce-only, no external font or image. */
const ACCENT = '#7851A9';
const PAGE_CSS = `*{box-sizing:border-box}[hidden]{display:none!important}
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:#f4f3f7;color:#1f1d2b}
.top{background:${ACCENT};color:#fff;padding:12px 20px;display:flex;align-items:baseline;gap:12px}
.top-brand{font-weight:700;font-size:1.1rem;letter-spacing:.01em}.top-tag{opacity:.85;font-size:.9rem}
main{padding:24px 12px 40px}
.card{background:#fff;max-width:600px;margin:0 auto;padding:24px;border-radius:12px;border:1px solid #e6e2ee;box-shadow:0 4px 18px rgba(31,29,43,.08)}
.card:has(#link-live:not([hidden])){max-width:1100px}
h1{font-size:1.35rem;line-height:1.3;margin:0 0 12px;overflow-wrap:anywhere}
p{margin:10px 0}.note{color:#565168;font-size:.95rem}
#link-status{font-weight:600;background:#f1ecf8;color:#3d2a5c;border-left:4px solid ${ACCENT};border-radius:6px;padding:10px 14px;margin:16px 0}
.actions,.extra p{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0 0}
button{font:inherit;font-weight:600;min-height:44px;padding:10px 20px;border-radius:8px;cursor:pointer;border:1px solid #cfc6de;background:#fff;color:${ACCENT}}
button:hover{background:#f6f2fb}
.primary{background:${ACCENT};border-color:${ACCENT};color:#fff}.primary:hover{background:#5b3a86;border-color:#5b3a86}
.primary+.secondary{margin-left:6px}
button:disabled,button:disabled:hover{cursor:not-allowed;opacity:.5;background:#e9e6ef;border-color:#d6d1df;color:#6f6984}
button:focus-visible{outline:3px solid #b79be0;outline-offset:2px}
#link-screen{display:block;width:100%;height:auto;margin:4px 0 12px;border:1px solid #d9d3e4!important;border-radius:10px;box-shadow:0 2px 10px rgba(31,29,43,.10);background:#fafafa}
#link-screen:focus{outline:3px solid ${ACCENT};outline-offset:3px}
.cover{margin:4px 0 12px;padding:48px 20px;text-align:center;font-weight:600;font-size:1.1rem;background:#f1ecf8;color:#3d2a5c;border:1px solid #d9d3e4;border-radius:10px}
@media (max-width:480px){.top{padding:10px 14px}main{padding:12px 8px 24px}.card{padding:16px;border-radius:10px}h1{font-size:1.15rem}
.actions button,.extra button{flex:1 1 100%}.primary+.secondary{margin-left:0}}`;

function pageHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Dreidas secure sign-in</title>
<style nonce="${nonce}">${PAGE_CSS}</style>
</head>
<body>
<header class="top"><span class="top-brand">Dreidas</span><span class="top-tag">Secure sign-in</span></header>
<main>
<div class="card">
<h1>Sign in<span id="link-account-sep" hidden>: </span><span id="link-account" data-testid="link-account"></span></h1>
<p class="note" data-testid="link-explain">This is a browser on the dealership's Dreidas device. You sign into your own account yourself. Dreidas staff do not watch the screen while you use this link. Nothing you type is stored.</p>
<p id="link-status" role="status" aria-live="polite">Connecting...</p>
<div id="invite-start" data-testid="invite-start" hidden>
<p class="note" data-testid="invite-explain">This link is yours to sign in when you are ready. Press Start: the dealership device opens a fresh sign-in, and you have up to 30 minutes (10 minutes without a click or key) to finish. If it times out or you cancel, you can start again.</p>
<p class="actions"><button type="button" id="invite-start-button" data-testid="invite-start-button" class="primary" disabled>Start sign-in</button></p>
</div>
<div id="link-live" hidden>
<canvas id="link-screen" width="1280" height="900" tabindex="0" aria-label="The browser on the dealership's device"></canvas>
<p id="link-cover" class="cover" data-testid="link-cover" hidden>${esc(SIGNED_IN_SCREEN)}</p>
<p class="note">Click the picture, then type as usual. When the site shows that you are signed in, press "I'm signed in".</p>
<p class="actions"><button type="button" id="link-finish" data-testid="link-finish" class="primary">I'm signed in</button><button type="button" id="link-cancel" data-testid="link-cancel" class="secondary">Cancel sign-in</button></p>
<div class="extra">${EXTENSION_BUTTONS('link')}</div>
</div>
</div>
</main>
<script nonce="${nonce}">${VIEWER_CORE}${LINK_BOOT}</script>
</body>
</html>`;
}

/** Counts refusals and writes one log line at most every ten seconds: a count only, never what was sent. */
class RefusalCounter {
  private counts: Record<string, number> = {};
  private lastLog = 0;
  constructor(private readonly logger: Logger) {}
  note(kind: 'link_not_valid' | 'too_many_tries' | 'bad_origin' | 'bad_request'): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    const now = Date.now();
    if (now - this.lastLog < REFUSAL_LOG_EVERY_MS) return;
    this.lastLog = now;
    this.logger.log('warn', 'remote sign-in refusals', { ...this.counts });
    this.counts = {};
  }
}

export interface RemoteSignInPage {
  /** True when the path belongs to the feature (and the request was answered). */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

/** The path belongs to the remote sign-in page: /remote-sign-in or anything under /remote-sign-in/. */
export function isRemoteSignInPath(pathname: string): boolean {
  return pathname === '/remote-sign-in' || pathname.startsWith(PAGE_PATH);
}

/**
 * The client address for the rate limit. Behind a local proxy or tunnel (the remote address is loopback) the proxy's
 * own X-Forwarded-For entry, the last one, names the client; any other address is used as it is.
 */
function clientAddress(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? '';
  const host = remote.replace(/^::ffff:/, '');
  const forwarded = req.headers['x-forwarded-for'];
  if (isLoopbackHost(host) && typeof forwarded === 'string' && forwarded.trim()) {
    const parts = forwarded.split(',');
    return parts[parts.length - 1]!.trim().slice(0, 64);
  }
  return host;
}

export function remoteSignInPage(cloud: Cloud, settings: RemoteSignInSettings, logger: Logger): RemoteSignInPage {
  const wsOrigin = settings.origin.replace(/^http/, 'ws');
  const everyone = new TokenBucket(TRIES_PER_SECOND, TRIES_BURST);
  const perAddress = new Map<string, TokenBucket>();
  const refusals = new RefusalCounter(logger);

  const policy = (nonce: string) =>
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
    `connect-src ${settings.origin}${REDEEM_PATH} ${wsOrigin}${WS_PATH} ${settings.origin}${INVITE_PATH}; img-src blob: data:; ` +
    `form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;

  const secure = (res: ServerResponse, nonce: string) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', policy(nonce));
  };

  const allowTry = (req: IncomingMessage): boolean => {
    const address = clientAddress(req);
    let bucket = perAddress.get(address);
    if (!bucket) {
      if (perAddress.size >= MAX_TRACKED_ADDRESSES) perAddress.clear();
      bucket = new TokenBucket(TRIES_PER_SECOND, TRIES_BURST);
      perAddress.set(address, bucket);
    }
    // Both must allow it; the per-address bucket first, so one noisy address does not drain everyone's at once.
    return bucket.take() && everyone.take();
  };

  /** The checks every POST here gets, in this order: Origin, rate limit, JSON. Null when the request was refused. */
  const guardedBody = async (req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> => {
    if (req.headers.origin !== settings.origin) {
      refusals.note('bad_origin');
      sendJson(res, 403, { error: 'BAD_ORIGIN' });
      return null;
    }
    if (!allowTry(req)) {
      refusals.note('too_many_tries');
      sendJson(res, 429, { error: 'TOO_MANY_TRIES' });
      return null;
    }
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      refusals.note('bad_request');
      sendJson(res, 415, { error: 'JSON_REQUIRED' });
      return null;
    }
    try {
      const body = (await readJson(req, 2048)) as unknown;
      return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    } catch (err) {
      refusals.note('bad_request');
      const status = err instanceof HttpError ? err.status : 400;
      sendJson(res, status, { error: 'BAD_REQUEST' });
      return null;
    }
  };

  /** One same answer for every link or invite that does not work. */
  const notValid = (res: ServerResponse): void => {
    refusals.note('link_not_valid');
    sendJson(res, 404, { error: 'LINK_NOT_VALID' });
  };

  const redeem = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await guardedBody(req, res);
    if (!body) return;
    const redeemed = await redeemSignInLink(cloud, body['token'], body['binding']);
    if (!redeemed) return notValid(res);
    sendJson(res, 200, { ticket: redeemed.ticket, label: redeemed.label, ...(redeemed.binding ? { binding: redeemed.binding } : {}) });
  };

  const openInvite = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await guardedBody(req, res);
    if (!body) return;
    const opened = await openSignInInvite(cloud, body['invite'], body['binding']);
    if (!opened) return notValid(res);
    sendJson(res, 200, { label: opened.label, open: opened.open, ...(opened.binding ? { binding: opened.binding } : {}) });
  };

  /** A refused Start (box offline, a sign-in already open, the day's limit) is an answer, not a refused try. */
  const startInvite = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await guardedBody(req, res);
    if (!body) return;
    const started = await startFromInvite(cloud, body['invite'], body['binding']);
    if (started.ok) return sendJson(res, 200, { link: started.link, resumed: started.resumed });
    if (started.code === 'NOT_VALID') return notValid(res);
    sendJson(res, 409, { error: started.code });
  };

  return {
    async handle(req, res) {
      const pathname = new URL(req.url ?? '/', 'http://local').pathname;
      if (!isRemoteSignInPath(pathname)) return false;
      const nonce = randomToken(18);
      secure(res, nonce);
      try {
        if (pathname === '/remote-sign-in' && req.method === 'GET') redirect(res, PAGE_PATH, 302);
        else if (pathname === PAGE_PATH && req.method === 'GET') sendHtml(res, 200, pageHtml(nonce));
        else if (pathname === REDEEM_PATH && req.method === 'POST') await redeem(req, res);
        else if (pathname === INVITE_OPEN_PATH && req.method === 'POST') await openInvite(req, res);
        else if (pathname === INVITE_START_PATH && req.method === 'POST') await startInvite(req, res);
        else sendJson(res, 404, { error: 'NOT_FOUND' });
      } catch (err) {
        logger.log('error', 'remote sign-in page failed', { method: req.method, path: pathname, error: String(err) });
        if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL' });
      }
      return true;
    },
  };
}
