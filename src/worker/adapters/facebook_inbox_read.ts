import { setTimeout as sleep } from 'node:timers/promises';
import type { ElementHandle, Page } from 'playwright';
import { sha256Hex } from '../../shared/crypto.js';
import { FACEBOOK_BASE_URL, FACEBOOK_HOST, INBOX_LANDMARK_ROLES, isInboxLayoutReadReason, sanitizeInboxLayout, type InboxLayoutRecord, type InboxThread } from '../../shared/protocol.js';
import { isAttachmentLabel } from '../../shared/inbox-text.js';
import { fingerprint, placeWindow, type ChatMemory, type Remembered } from './facebook_chat_memory.js';
import { PreconditionError, SessionLostError, type AdapterContext } from './types.js';

/**
 * The D37 Facebook inbox reader (task inb-1): reads the account's Marketplace inbox through the worker-controlled,
 * signed-in browser session (Playwright on the account's own profile), not through an extension. Isolated: nothing
 * imports it yet (fbw-1 wires it into the Store-UI adapter's readInbox).
 *
 * It is a port of the bridge build's inbox reader (DREIDAS/dreidas-market-lister, cycle3/inbox-reader c5cc72c,
 * src/content/facebook/inbox/reader.ts): the same list rows, the same thread identity (the header "Conversation titled
 * <buyer> · <title>" and the message log "Messages in conversation titled <buyer> · <title>", matched exactly, never on
 * the title alone), the same bubble label grammar and the same fail-closed refusals. What is new: the thread id comes
 * from the thread's address after the row is opened, the listing id from the thread's own item link, and stable
 * message ids (docs/specs/FACEBOOK_INBOX.md).
 *
 * Every selector, path and phrase here is UNVERIFIED against live Facebook: the labels match the one recorded dock
 * (test/fixtures/facebook-fake/thread.html), the thread address /messages/t/<id>/ and the data-message-id attribute
 * are assumptions until a supervised live run.
 *
 * What it does to the page: page.goto to the inbox, one mouse click on the first line (buyer · title) of an inbox
 * row to open that thread, and on the inbox list only the two plain clicks a person would make to get the list in
 * view (fix-inbox-layout-unsupported): the Selling tab when another tab is selected (at most once per inbox opening),
 * and the Close button of a dismissible info dialog (at most twice per inbox opening; see DISMISSIBLE in SNAPSHOT_SRC:
 * never a login, checkpoint, identity, code, PIN or restriction prompt, never an alert dialog or a dialog with a field
 * or a form). Nothing else: no keyboard, no typing, no scrolling of its own. Before each click, a short in-page guard
 * stops a trusted press that would land anywhere but on that target (the row's own menu, for instance) before the page
 * sees it; the guard only listens, and it is removed after that click or after clickTimeoutMs + 1 s. A read that stops
 * for the inbox's layout carries a structural record of the page (InboxLayoutRecord: roles, tab labels from a fixed
 * list, counts, the viewport; never a name or a message).
 * Opening a thread may mark it read on Facebook (UNVERIFIED). Each read is bounded (timing.totalMs, timing.maxThreads):
 * the time left is checked before any call into the page is started, and every call is raced against it, so a busy
 * renderer ends the read with read_time_exhausted and a call that fails or answers late is still handled (a late
 * handle is released). A click that fails is never taken as proof the thread stayed closed: the page is read after it
 * like after any click, and a page that closed during the read ends it with page_error, never a partial result. The in-page snapshot is plain JavaScript source and returns only paths, codes, names, titles,
 * message texts and ids; nothing here logs page text, and every error carries a fixed code only (never a name or a
 * message).
 */

export interface InboxReadTiming {
  /** The longest one page (the inbox list or one thread) is waited for to render and hold still. */
  capMs: number;
  pollMs: number;
  /** The whole read, every thread included. Past it the read stops with read_time_exhausted. */
  totalMs: number;
  /** At most this many inbox rows (top first) are opened per read; the rest are left for the next read. */
  maxThreads: number;
  navTimeoutMs: number;
  clickTimeoutMs: number;
}

export const DEFAULT_INBOX_READ_TIMING: InboxReadTiming = {
  capMs: 15_000,
  pollMs: 500,
  totalMs: 180_000,
  maxThreads: 20,
  navTimeoutMs: 30_000,
  clickTimeoutMs: 5_000,
};

export const INBOX_PATH = '/marketplace/inbox/';

/**
 * Where the conversation list comes from (owner 2026-12-04: "lets stop using the page. lets only use popup").
 *  - 'page': the Marketplace inbox page, loaded again for every conversation that is opened. On 2026-12-04 Facebook
 *    blocked the pilot account from that page twice ("going too fast").
 *  - 'popup' (META_LISTER_INBOX_VIA=popup): the header's Messenger panel on whatever Facebook page the tab is on, its
 *    Marketplace row, and the list that row opens inside the panel. No page is loaded (only Facebook's home page, once,
 *    when the tab is not on Facebook or is on /marketplace/; the inbox page itself is read in place, #356). Structure SEEN LIVE 2026-12-05 by the pop-up probe
 *    (src/worker/popup-probe.ts, BUILD_LOG): the icon and its count badge, the dialog "Messenger", the Marketplace
 *    row (a button, no link), the second grid with a Back button, rows of four lines "buyer · title", preview, "·",
 *    time, each with one /messages/t/<id>/ link. UNVERIFIED: that a click on such a row opens the same chat box an
 *    inbox row opens, that the panel then gets out of the way, and the "Close chat" button of a box.
 * Read once when the worker starts. A thread keeps the id it has on the page (listing + buyer), so a lead read through
 * the page is the same lead through the pop-up; the row's own thread link is not used for the id.
 */
export const INBOX_VIA: 'page' | 'popup' = process.env['META_LISTER_INBOX_VIA'] === 'popup' ? 'popup' : 'page';
const INBOX_URL = `${FACEBOOK_BASE_URL}${INBOX_PATH}`;

/** The thread address after a row is opened (UNVERIFIED). Its number is the thread's own id. */
const THREAD_PATH_RE = /^\/messages\/t\/(\d{5,30})\/?$/;
const INBOX_PATH_RE = /^\/marketplace\/inbox\/?$/;
const LISTING_ID_RE = /^\d{5,30}$/;
const FB_MESSAGE_ID_RE = /^[0-9A-Za-z._:$-]{1,150}$/;
const SELF_NAME = 'You';
const STARTED_SUFFIX = ' started this chat.';
const MAX_BODY = 10_000;
const MAX_MESSAGES = 500;
const MAX_NAME = 200;

/** Facebook's own words for a blocked or rate-limited account (the same list as facebook_page_read.ts), lower-cased. */
const RESTRICTION_PHRASES = [
  "You're temporarily blocked",
  'temporarily restricted',
  "You can't use this feature right now",
  'Limit reached',
  'going too fast',
  'We limit how often you can',
  "didn't follow our Commerce Policies",
  'Your account is restricted',
].map((p) => p.toLowerCase());

/** The account shows a restriction or rate-limit page. A PreconditionError, so nothing more is done on this account. */
export class FacebookAccountRestrictedError extends PreconditionError {
  constructor() {
    super('FACEBOOK_ACCOUNT_RESTRICTED');
  }
}

export type InboxUnavailableReason =
  | 'navigation_failed'
  | 'wrong_page'
  | 'layout_unsupported'
  | 'dialog_open'
  | 'list_not_rendered'
  | 'page_error'
  | 'read_time_exhausted';

/**
 * The inbox could not be read as a whole. Nothing was read into the result; safe to read again later. A stop for the
 * inbox's layout (wrong_page, layout_unsupported, dialog_open, list_not_rendered) carries `layout`, the privacy-safe
 * structural record of what the page looked like (fix-inbox-layout-unsupported).
 */
export class InboxUnavailableError extends Error {
  constructor(
    readonly reason: InboxUnavailableReason,
    readonly layout?: InboxLayoutRecord,
  ) {
    super(`FACEBOOK_INBOX_UNAVAILABLE:${reason}`);
  }
}

/** Why one thread was left out of a read (codes only, never a name). */
export type InboxSkipReason =
  | 'no_listing'
  | 'ambiguous_row'
  | 'ambiguous_buyer'
  | 'row_moved'
  | 'thread_not_opened'
  | 'thread_not_rendered'
  | 'identity_mismatch'
  | 'ambiguous_thread'
  | 'ambiguous_listing'
  | 'unknown_author'
  | 'message_unreadable'
  | 'message_conflict'
  | 'message_too_long'
  | 'history_incomplete'
  /**
   * #374: the newest messages of a long chat did not fit what the box remembers of it in exactly one way (too many new
   * messages since the last read, a message gone or changed, or a repeated pattern): left out, nothing guessed.
   */
  | 'history_unplaced'
  /** The salesperson started this chat ("You started this chat." first): not a buyer writing about our listing (#374). */
  | 'self_started'
  /** Every line of the row sits inside a link that leaves the inbox (a profile, an item): nothing is safe to click (#374). */
  | 'row_links_away'
  | 'message_id_mixed'
  | 'duplicate_thread'
  | 'over_thread_limit';

/** Counts and shapes of what a read left out, for the log only: never a name, a message or an id. Not part of the result. */
export interface InboxReadNotes {
  /** A clicked row that did not open as a thread (at most 5). */
  not_opened: { path_shape: string; dialog: boolean; heads: number; others: number; logs: number; row_has_thread_link: boolean; boxed: boolean; box_thread_links: number; head_link: LinkKind; click_line: number }[];
  /** A thread that opened but was left out: its code and counts (at most 5). */
  left_out: (ReturnType<typeof threadShape> & { skip: InboxSkipReason; earlier?: EarlierNote; top?: Record<string, unknown> })[];
  /**
   * #374: every click of the read whose page address differs before and after it, or from the one before it (the inbox
   * tab leaves its page during reads; which click moves it is what this records). Address shapes only (pathShape).
   */
  moves?: { what: string; before: string; after: string }[];
  /**
   * #374, long chats (counts only): read from the start with the newest messages in view (full), joined from its start
   * and its newest messages (joined), its newest messages placed onto what the box remembers (placed), left out as
   * history_unplaced (unplaced), and moves of the log to its bottom (to_bottom).
   */
  long?: { full: number; joined: number; placed: number; unplaced: number; to_bottom: number };
}
const READ_NOTES = new WeakMap<InboxReadResult, InboxReadNotes>();
/** The notes of a result readFacebookInbox returned (empty lists for any other object). */
export const inboxReadNotes = (r: InboxReadResult): InboxReadNotes => READ_NOTES.get(r) ?? { not_opened: [], left_out: [] };

/** Facebook's own first path parts; any other one-part address is someone's profile and is logged as "/<profile>/". */
const FB_ROUTES = new Set(['marketplace', 'messages', 'notifications', 'watch', 'groups', 'friends', 'home.php', 'profile.php', 'reel', 'reels', 'stories', 'gaming', 'bookmarks', 'saved', 'events', 'pages', 'settings', 'help']);
/** The page's address as a shape for the log: digits as #, a profile's name as <profile>. Never a name. */
export function pathShape(url: string): string {
  let p: string;
  try {
    p = new URL(url).pathname;
  } catch {
    return 'unknown';
  }
  const parts = p.split('/').filter(Boolean);
  if (parts.length >= 1 && !FB_ROUTES.has(parts[0]!)) return parts.length === 1 ? '/<profile>/' : '/<profile>/...';
  return p.replace(/\d/g, '#').slice(0, 120);
}
/** The page's address shape, or 'closed' / 'unknown'; never throws (diagnostics must not change a read). */
function shapeOf(page: Page): string {
  try {
    if (page.isClosed()) return 'closed';
    return pathShape(page.url());
  } catch {
    return 'unknown';
  }
}
/** The click trail of the read running on a page (#374 diagnostics); null outside a read. */
const MOVES = new WeakMap<Page, { what: string; before: string; after: string }[]>();
const LAST_PATH = new WeakMap<Page, string>();
/** Records one click's before and after address when either differs from the last address seen on this page. */
function noteClick(page: Page, what: string, before: string): void {
  const trail = MOVES.get(page);
  if (!trail) return;
  const after = shapeOf(page);
  const last = LAST_PATH.get(page) ?? before;
  if ((before !== last || after !== before) && trail.length < 12) trail.push({ what, before, after });
  LAST_PATH.set(page, after);
}

export interface InboxReadResult {
  /** Exactly the readInbox contract (src/shared/protocol.ts InboxThreadSchema). */
  threads: InboxThread[];
  /** external_thread_id to the listing title the thread's header shows. */
  listing_titles: Record<string, string>;
  /**
   * external_thread_id to the listing price in cents, only for threads whose box shows exactly one price line
   * "$<amount> - <listing title>" outside the message log (the recorded dock's layout; live layout UNVERIFIED). Absent
   * when no thread showed one.
   */
  listing_prices?: Record<string, number>;
  /** One code per row left out, in inbox order; over_thread_limit once at the end when rows were left for later. */
  skipped: InboxSkipReason[];
  /** What the page looked like when a clicked row did not open as a thread: shapes and counts only (at most 5). */
}

/**
 * One snapshot. `arg.mode` is 'list' (the inbox rows, and the page's structure), 'pick' (the first line of the row at
 * arg.index, only when the row is still arg.buyer · arg.title; picking it arms the one-click guard for arg.ms),
 * 'control' (arg.what 'close': the Close button of the first dismissible dialog, or 'selling': the unselected Selling
 * tab of the main region; only on the inbox, with no login, challenge or restriction showing; picking it arms the
 * guard the same way) or 'thread' (the open thread named arg.buyer · arg.title). Plain JavaScript, evaluated as an expression; keep it free of template interpolation
 * and of anything a bundler would rewrite.
 */
/** Page source shared by the reader and the sender: hiddenChats(dlg), the Messenger chats panel held in the page but not shown. */
export const HIDDEN_CHATS_SRC = String.raw`var hiddenChats = function (dlg) {
    // Seen live 2026-12-04 11:49Z: with an unread notification the header's Notifications panel is held the same way
    // (a dialog labelled "Notifications", nothing on screen). The same rule: only by its exact label, and only when not shown.
    var label = String(dlg.getAttribute('aria-label') || '').trim().toLowerCase();
    if (dlg.getAttribute('role') !== 'dialog' || (label !== 'messenger' && label !== 'notifications')) return false;
    if (dlg.querySelector('input[type="password"],form,iframe,[role="alertdialog"]')) return false;
    // A sign-in or checkpoint link refuses the Messenger panel only. The Notifications panel is a list of links to any
    // Facebook page: seen live 2026-12-13 (#506), its "login from a new device" notification links to /login_alerts/start/,
    // and that link made the held panel count as an open dialog, so every read stopped. Shown, it still counts (below).
    if (label === 'messenger' && dlg.querySelector('a[href*="/login"],a[href*="/checkpoint"]')) return false;
    if (label === 'messenger' && (!dlg.querySelector('[role="grid"]') || !dlg.querySelector('[role="tablist"]'))) return false;
    // Pop-up mode: the panel is the reader's own list, shown or not; it is never counted as a dialog in the way.
    if (label === 'messenger' && ${INBOX_VIA === 'popup'}) return true;
    var r = dlg.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return true;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return true;
    if (typeof dlg.checkVisibility === 'function' && !dlg.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
    var cx = Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1), cy = Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1);
    var top = document.elementFromPoint(cx, cy);
    return !(top && dlg.contains(top));
  };`;

/**
 * Page source shared by the reader and the sender: startShown(log, box), whether the start of the open conversation is
 * rendered although Facebook drew no opening line. Seen live on Founder B's account (#374, read of 2026-12-07 03:34:57Z, log
 * moved to its top, nothing loading): a buyer's Marketplace chat holding all of its messages shows Facebook's
 * conversation header inside the message log, above its first message (a picture, a link, 5 to 11 lines of text), and
 * no "<buyer> started this chat." anywhere. That header is drawn only where the conversation begins. True when, inside
 * the log and before its first message (in page order), there are a picture, a link and at least 3 lines of text that
 * are not part of a message, and nothing in the box is loading ([role=progressbar]).
 */
export const START_SHOWN_SRC = String.raw`var startShown = function (log, box) {
    var BUB = '[role="button"][aria-label^="Enter, Message sent "]';
    var first = log.querySelector(BUB);
    if (!first) return false;
    if ((box || log).querySelector('[role="progressbar"]')) return false;
    var pics = 0, links = 0, lines = 0;
    var els = log.querySelectorAll('[role="img"],img,a[href]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.contains(first) || el.closest(BUB) || (first.compareDocumentPosition(el) & 2) === 0) continue;
      if (el.matches('a[href]')) links++; else pics++;
    }
    var walk = document.createTreeWalker(log, NodeFilter.SHOW_TEXT), tn;
    while ((tn = walk.nextNode())) {
      var pe = tn.parentElement;
      if (!pe || pe.closest(BUB) || (first.compareDocumentPosition(tn) & 2) === 0) continue;
      if (String(tn.nodeValue).replace(/\s+/g, '') !== '') lines++;
    }
    return pics >= 1 && links >= 1 && lines >= 3;
  };`;

/**
 * Page source shared by the reader and the sender (#374): logScroller(log), the element that scrolls the open message
 * log (the first holder of its first message that scrolls and has more to show), or null when the whole log is in
 * view; logScroll(log), where it stands: { top, height, content } or null. The pop-up chat box draws only part of a
 * long conversation (live 2026-12-08, 250 px tall, 1614 px of content): a read is of its newest messages only when the
 * log stands at its bottom.
 */
export const LOG_SCROLL_SRC = String.raw`var logScroller = function (log) {
    var at = log.querySelector('[role="button"][aria-label^="Enter, Message sent "]') || log;
    for (var up = at; up && up !== document.body && up !== document.documentElement; up = up.parentElement) {
      var oy = getComputedStyle(up).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && up.scrollHeight > up.clientHeight + 4) return up;
    }
    return null;
  };
  var logScroll = function (log) {
    var sc = logScroller(log);
    return sc ? { top: Math.round(sc.scrollTop), height: Math.round(sc.clientHeight), content: Math.round(sc.scrollHeight) } : null;
  };`;

/** Pixels the log may stand above its very bottom and still count as at its bottom (rounding, a last half line). */
const BOTTOM_SLACK_PX = 8;

const SNAPSHOT_SRC = String.raw`(function (arg) {
  ${START_SHOWN_SRC}
  ${LOG_SCROLL_SRC}
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/ /g, ' ').replace(/\s+/g, ' ').trim(); };
  var ROW = 'div[role="button"]', LINE = 'span[dir="auto"]', MENU = '[aria-haspopup="dialog"]';
  var HEAD = '[aria-label^="Conversation titled "]', LOG = '[aria-label^="Messages in conversation titled "]';
  var BUBBLE = '[role="button"][aria-label^="Enter, Message sent "]';
  var SEP = ' · ';
  var path = location.pathname;
  var block = null;
  if (/^\/(checkpoint|two_step_verification|two_factor|auth_platform)(\/|$)/.test(path)) block = 'challenged';
  else if (path.indexOf('/login') === 0 || path === '/marketplace/') block = 'logged_out';
  else if (document.querySelector('input[type="password"]')) block = 'logged_out';
  var main = document.querySelector('[role="main"]');
  var root = main || document.body;
  var restricted = false;
  // Text a buyer chose is cut from a detached copy first, so quoting a phrase (or naming yourself "Limit Reached") is
  // not a restriction: inbox rows, the thread header (the buyer's name), the message log and its bubbles, the composer,
  // any link to a thread, and a side conversation list (navigation, rows, grid cells, list items; that live layout is
  // UNVERIFIED).
  var scan = function (el) {
    var copy = el.cloneNode(true);
    var cut = copy.querySelectorAll(ROW + ',' + HEAD + ',' + LOG + ',' + BUBBLE + ',[contenteditable],a[href*="/messages/t/"],[role="navigation"],[role="row"],[role="gridcell"],[role="listitem"],[role="option"]');
    for (var c = 0; c < cut.length; c++) if (cut[c].parentNode) cut[c].parentNode.removeChild(cut[c]);
    var text = clean(copy.textContent).toLowerCase().replace(/[‘’]/g, "'");
    for (var p = 0; p < arg.phrases.length; p++) if (text.indexOf(arg.phrases[p]) >= 0) restricted = true;
  };
  if (root) scan(root);
  // A dialog or alert dialog outside the main region (a notice over the page; where Facebook puts one is UNVERIFIED) is
  // read the same way, with the same cuts, so a restriction shown there stops the read too.
  // Seen live 2026-12-04 (a picture of the page): with an unread chat, the page holds the header's Messenger chats
  // panel as a dialog that is NOT shown. Only that panel (a plain dialog labelled exactly "Messenger" holding the chats
  // grid and its tabs, no password field, form or frame), and only while nothing of it is on screen, is not counted
  // as an open dialog. Every other dialog counts, shown or not.
  ${HIDDEN_CHATS_SRC}
  var dialogs = Array.prototype.filter.call(document.querySelectorAll('[role="dialog"],[role="alertdialog"]'), function (x) { return !hiddenChats(x); });
  for (var d = 0; d < dialogs.length; d++) if (main && !main.contains(dialogs[d])) scan(dialogs[d]);
  var dialog = dialogs.length > 0;
  var base = { path: path, block: block, restricted: restricted, dialog: dialog };
  // The one-click guard: until the next trusted click, a press that would land anywhere but inside target is stopped
  // before the page sees it. It only listens; it never creates or sends an event, and it is removed after the first
  // trusted click or after ms, whichever comes first.
  var arm = function (target, ms) {
    var kinds = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    var guard = function (e) {
      if (!e.isTrusted) return;
      if (!(e.target instanceof Node) || !target.contains(e.target)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      if (e.type === 'click') off();
    };
    var off = function () { for (var u = 0; u < kinds.length; u++) window.removeEventListener(kinds[u], guard, true); };
    for (var w = 0; w < kinds.length; w++) window.addEventListener(kinds[w], guard, true);
    setTimeout(off, ms);
    return target;
  };
  var label = function (el) { return clean(el.getAttribute('aria-label')); };
  var closeButtons = function (dlg) {
    var out = [];
    var bs = dlg.querySelectorAll('[role="button"][aria-label],button[aria-label]');
    for (var i = 0; i < bs.length; i++) { var l = label(bs[i]).toLowerCase(); if (l === 'close' || l === 'dismiss') out.push(bs[i]); }
    return out;
  };
  // DISMISSIBLE: a plain info dialog a person closes with one click on its Close button. Only role=dialog (never an
  // alert dialog), with no field, form or frame, no thread or login link, exactly one Close (or Dismiss) button and at
  // most two other buttons, and none of the words of a sign-in, checkpoint, identity, code, PIN or restriction prompt
  // in its text or label. Anything else is left alone and the read stops with dialog_open.
  var DENY = /(^|[^a-z])(password|passcode|log ?in|sign ?in|confirm|verify|verification|identity|security|suspicious|checkpoint|code|pin|restricted|restriction|blocked|disabled|appeal|locked|unusual|captcha|two-factor|authentication|limit|policy|policies|warning)([^a-z]|$)/;
  var dismissible = function (dlg) {
    if (dlg.getAttribute('role') !== 'dialog') return null;
    if (dlg.querySelector('input,textarea,select,[contenteditable],form,iframe,[role="textbox"],[role="dialog"],[role="alertdialog"]')) return null;
    if (dlg.querySelector('a[href*="/messages/t/"],a[href*="/login"],a[href*="/checkpoint"],a[href*="two_step"],a[href*="two_factor"]')) return null;
    var closes = closeButtons(dlg);
    if (closes.length !== 1) return null;
    if (dlg.querySelectorAll('[role="button"],button').length - 1 > 2) return null;
    var text = (clean(dlg.textContent) + ' ' + label(dlg)).toLowerCase().replace(/[‘’]/g, "'");
    if (DENY.test(text)) return null;
    return closes[0];
  };
  // CHATS PANEL (seen live 2026-12-04): the header's own Messenger chats panel, left open over the inbox. A plain
  // dialog labelled exactly "Messenger" that holds the chats grid and its tabs, and no password field, form or frame.
  // A person closes it with a click beside it: here, one click on the Selling tab that is already selected (it changes
  // nothing). Nothing else is ever closed that way.
  var chatsPanel = function (dlg) {
    if (dlg.getAttribute('role') !== 'dialog' || label(dlg).toLowerCase() !== 'messenger') return false;
    if (dlg.querySelector('input[type="password"],form,iframe,[role="alertdialog"],a[href*="/login"],a[href*="/checkpoint"]')) return false;
    return !!dlg.querySelector('[role="grid"]') && !!dlg.querySelector('[role="tablist"]');
  };
  var sellingTab = function () {
    if (!main) return null;
    var found = null, selected = false;
    var ts = main.querySelectorAll('[role="tab"]');
    for (var i = 0; i < ts.length; i++) {
      if (clean(ts[i].textContent) !== 'Selling' || ts[i].closest('[role="dialog"],[role="alertdialog"]')) continue;
      if (ts[i].getAttribute('aria-selected') === 'true') selected = true;
      else if (found === null) found = ts[i];
    }
    return selected ? null : found;
  };
  // ---- the pop-up (INBOX_VIA) ----
  var POPUP = ${INBOX_VIA === 'popup'};
  var onScreen = function (el) {
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return false;
    var top = document.elementFromPoint(Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1), Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1));
    return !!top && (el.contains(top) || top.contains(el));
  };
  // The shown Messenger panel: a dialog labelled exactly "Messenger" with a grid, and no password field or frame.
  var panel = null;
  if (POPUP) {
    var pds = document.querySelectorAll('[role="dialog"]');
    for (var pi = 0; pi < pds.length; pi++) {
      if (label(pds[pi]).toLowerCase() !== 'messenger' || !pds[pi].querySelector('[role="grid"]')) continue;
      if (pds[pi].querySelector('input[type="password"],iframe,[role="alertdialog"],a[href*="/login"],a[href*="/checkpoint"]')) continue;
      if (onScreen(pds[pi])) { panel = pds[pi]; break; }
    }
  }
  // The Marketplace list is open when the panel shows a Back button outside every row (seen live 2026-12-05).
  var panelBack = function () {
    if (!panel) return false;
    var bs = panel.querySelectorAll('[aria-label="Back"]');
    for (var i = 0; i < bs.length; i++) if (!bs[i].closest('[role="row"]')) return true;
    return false;
  };
  var panelState = !panel ? 'closed' : panelBack() ? 'marketplace' : 'chats';
  // The header's Messenger button: outside every dialog and the main region. Seen live: the 40 px icon and, on its
  // corner, its small count badge, both a button with the same label; the icon is the one every other touches and
  // that is at least twice their size. Anything else is ambiguous: null.
  var headerButton = function () {
    var c = [];
    var els = document.querySelectorAll('[role="button"][aria-label^="Messenger"]');
    for (var i = 0; i < els.length; i++) {
      var l = label(els[i]);
      if (!(l === 'Messenger' || l.indexOf('Messenger,') === 0)) continue;
      if (els[i].closest('[role="dialog"],[role="alertdialog"],[role="main"]') || !onScreen(els[i])) continue;
      c.push(els[i]);
    }
    c = c.filter(function (x) { return !c.some(function (y) { return y !== x && y.contains(x); }); });
    if (c.length <= 1) return c.length === 1 ? c[0] : null;
    var rs = c.map(function (x) { return x.getBoundingClientRect(); });
    var big = 0;
    for (var b = 1; b < rs.length; b++) if (rs[b].width * rs[b].height > rs[big].width * rs[big].height) big = b;
    for (var j = 0; j < rs.length; j++) {
      if (j === big) continue;
      var touches = rs[j].left < rs[big].right && rs[j].right > rs[big].left && rs[j].top < rs[big].bottom && rs[j].bottom > rs[big].top;
      if (!touches || rs[j].width * rs[j].height * 2 > rs[big].width * rs[big].height) return null;
    }
    return c[big];
  };
  // The panel's Marketplace row: the one row whose first line is exactly "Marketplace" and that holds no link.
  var marketRow = function () {
    if (!panel || panelState !== 'chats') return null;
    var found = [];
    var rows = panel.querySelectorAll('[role="row"]');
    for (var i = 0; i < rows.length; i++) {
      var first = rows[i].querySelector(LINE);
      if (first && clean(first.textContent) === 'Marketplace' && !rows[i].querySelector('a[href]')) found.push(rows[i]);
    }
    if (found.length !== 1) return null;
    return found[0].querySelector('[role="button"]') || found[0];
  };
  // The rows of the Marketplace list: the panel's last grid. A row counts with exactly one thread link and at least
  // three lines; its first line is "buyer · title". The link's id is not used (see INBOX_VIA): hrefId stays null.
  var popupRows = function () {
    var out = [];
    if (!panel || panelState !== 'marketplace') return out;
    var grids = panel.querySelectorAll('[role="grid"]');
    var rows = grids[grids.length - 1].querySelectorAll('[role="row"]');
    for (var i = 0; i < rows.length; i++) {
      var el = rows[i];
      var links = 0, as = el.querySelectorAll('a[href]');
      for (var k = 0; k < as.length; k++) if (/\/messages\/t\/\d{5,30}(\/|$|\?)/.test(as[k].getAttribute('href') || '')) links++;
      if (links !== 1) continue;
      var ls = [], first = null;
      var lines = el.querySelectorAll(LINE);
      for (var j = 0; j < lines.length; j++) {
        var ln = lines[j];
        if (ln.closest('[aria-haspopup]')) continue;
        var up = ln.parentElement ? ln.parentElement.closest(LINE) : null;
        if (up && el.contains(up)) continue;
        if (first === null) first = ln;
        ls.push(clean(ln.textContent));
      }
      if (ls.length < 3 || first === null) continue;
      var head = ls[0];
      var at = head.indexOf(SEP);
      out.push({ el: el, line: first, buyer: at >= 0 ? head.slice(0, at).trim() : head, title: at >= 0 ? (head.slice(at + SEP.length).trim() || null) : null, hrefId: null });
    }
    return out;
  };
  if (arg.mode === 'control' && POPUP) {
    // Any Facebook page, the Marketplace inbox page included (the parked inbox tab, D87, #356).
    if (block !== null || restricted || location.hostname !== ${JSON.stringify(FACEBOOK_HOST)}) return null;
    if (dialog) return null;
    if (arg.what === 'messenger') { if (panel) return null; var hb = headerButton(); return hb ? arm(hb, arg.ms) : null; }
    if (arg.what === 'marketplace') { var mk = marketRow(); return mk ? arm(mk, arg.ms) : null; }
    if (arg.what === 'closechat') {
      // The chat box named arg.buyer · arg.title, and in it the one button labelled "Close chat" (UNVERIFIED live).
      var hx = document.querySelectorAll(HEAD), boxes = [];
      for (var x = 0; x < hx.length; x++) if (clean(hx[x].getAttribute('aria-label')) === 'Conversation titled ' + arg.buyer + SEP + arg.title) boxes.push(hx[x]);
      if (boxes.length !== 1) return null;
      var bx = boxes[0], lgx = null;
      while (bx && !(lgx = bx.querySelector(LOG))) bx = bx.parentElement;
      if (!bx || bx.querySelectorAll(HEAD).length !== 1) return null;
      var cl = bx.querySelectorAll('[role="button"][aria-label="Close chat"]');
      return cl.length === 1 ? arm(cl[0], arg.ms) : null;
    }
    return null;
  }
  if (arg.mode === 'control') {
    if (block !== null || restricted || !(path === '/marketplace/inbox' || path.indexOf('/marketplace/inbox/') === 0)) return null;
    if (arg.what === 'close') {
      for (var dc = 0; dc < dialogs.length; dc++) { var cb = dismissible(dialogs[dc]); if (cb) return arm(cb, arg.ms); }
      return null;
    }
    if (arg.what === 'away') {
      if (dialogs.length !== 1 || !chatsPanel(dialogs[0]) || !main) return null;
      var mt = main.querySelectorAll('[role="tab"]');
      for (var ai = 0; ai < mt.length; ai++) if (clean(mt[ai].textContent) === 'Selling' && mt[ai].getAttribute('aria-selected') === 'true' && !dialogs[0].contains(mt[ai])) return arm(mt[ai], arg.ms);
      return null;
    }
    if (arg.what === 'selling' && !dialog) { var st = sellingTab(); return st ? arm(st, arg.ms) : null; }
    return null;
  }
  // The kind of link a row's line sits inside or holds that would take the page away from the inbox: 'none' for no
  // link, or only the row's own thread link (/messages/t/); else 'profile', 'item' or 'other'. Numbers and kinds only.
  var linkKind = function (a) {
    var hf = a.getAttribute('href') || '';
    var pth = hf;
    try { pth = new URL(hf, location.href).pathname; } catch (e1) { return 'other'; }
    if (/^\/messages\/t\//.test(pth)) return 'none';
    if (/^\/marketplace\/item\//.test(pth)) return 'item';
    if (/^\/profile\.php$/.test(pth) || /^\/[A-Za-z0-9.]{3,}\/?$/.test(pth)) return 'profile';
    return 'other';
  };
  var awayLink = function (ln) {
    var a = ln.closest('a[href]');
    if (a) { var k0 = linkKind(a); if (k0 !== 'none') return k0; }
    var inner = ln.querySelectorAll('a[href]');
    for (var ii = 0; ii < inner.length; ii++) { var k1 = linkKind(inner[ii]); if (k1 !== 'none') return k1; }
    return 'none';
  };
  var rowEls = function () {
    var out = [];
    if (POPUP) return popupRows();
    if (!main) return out;
    var els = main.querySelectorAll(ROW);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.matches(MENU)) continue;
      var outer = el.parentElement ? el.parentElement.closest(ROW) : null;
      if (outer && main.contains(outer)) continue;
      var ls = [], first = null, headLink = 'none', clickAt = -1;
      var lines = el.querySelectorAll(LINE);
      for (var j = 0; j < lines.length; j++) {
        var ln = lines[j];
        if (ln.closest(MENU)) continue;
        var up = ln.parentElement ? ln.parentElement.closest(LINE) : null;
        if (up && el.contains(up)) continue;
        // #374 (live 2026-12-08): a click on a line inside a link follows the link (one row opened a profile on every
        // read). The click goes to the first line that is neither inside nor holding a link that leaves the inbox.
        var lk = awayLink(ln);
        if (ls.length === 0) headLink = lk;
        if (first === null && lk === 'none') { first = ln; clickAt = ls.length; }
        ls.push(clean(ln.textContent));
      }
      if (ls.length < 3 || ls[ls.length - 1] === '') continue;
      var head = ls[0];
      var at = head.indexOf(SEP);
      var buyer = at >= 0 ? head.slice(0, at).trim() : head;
      var title = at >= 0 ? head.slice(at + SEP.length).trim() : null;
      var hrefId = null, hrefConflict = false;
      var as = el.querySelectorAll('a[href*="/messages/t/"]');
      for (var k = 0; k < as.length; k++) {
        var m = /\/messages\/t\/(\d{5,30})(\/|$|\?)/.exec(as[k].getAttribute('href') || '');
        if (!m) continue;
        if (hrefId !== null && hrefId !== m[1]) hrefConflict = true;
        hrefId = m[1];
      }
      out.push({ el: el, line: first, buyer: buyer, title: title === '' ? null : title, hrefId: hrefConflict ? 'conflict' : hrefId, headLink: headLink, clickAt: clickAt });
    }
    return out;
  };
  if (arg.mode === 'pick') {
    var rs = rowEls();
    var r = rs[arg.index];
    if (!r || r.buyer !== arg.buyer || r.title !== arg.title || !r.line) return null;
    // The one click goes to the row's first line (buyer · title). Playwright accepts a hit anywhere inside the row, the
    // row's own menu included, so until that click a trusted press that would land anywhere but on this line (the
    // menu over the line, for instance; where the menu sits on a live row is UNVERIFIED) is stopped (arm, above).
    return arm(r.line, arg.ms);
  }
  if (arg.mode === 'list') {
    var tab = 'none';
    if (main) {
      var tabs = main.querySelectorAll('[role="tab"]');
      for (var t = 0; t < tabs.length; t++) if (tabs[t].getAttribute('aria-selected') === 'true') tab = clean(tabs[t].textContent) === 'Selling' ? 'selling' : 'other';
    }
    var rows = [];
    if (block === null && !restricted) {
      var all = rowEls();
      for (var q = 0; q < all.length; q++) rows.push({ buyer: all[q].buyer, title: all[q].title, hrefId: all[q].hrefId, headLink: all[q].headLink || 'none', clickAt: typeof all[q].clickAt === 'number' ? all[q].clickAt : 0 });
    }
    base.main = !!main; base.tab = tab; base.rows = rows;
    if (POPUP) base.popup = { state: panelState, button: headerButton() !== null, marketRow: marketRow() !== null, panelRows: panel ? panel.querySelectorAll('[role="row"]').length : 0, facebook: location.hostname === ${JSON.stringify(FACEBOOK_HOST)} };
    // The page's structure, for the layout record (sanitised again outside the page: labels are kept only from fixed
    // word lists). Roles, tab labels, dialog labels, counts and the viewport; never a row, a name or a message.
    var landmarks = {};
    for (var lr = 0; lr < arg.roles.length; lr++) landmarks[arg.roles[lr]] = document.querySelectorAll('[role="' + arg.roles[lr] + '"]').length;
    var tabInfo = [];
    var allTabs = document.querySelectorAll('[role="tab"]');
    for (var ti = 0; ti < allTabs.length && ti < 12; ti++) {
      tabInfo.push({ label: clean(allTabs[ti].textContent).slice(0, 40), selected: allTabs[ti].getAttribute('aria-selected') === 'true', in_main: !!main && main.contains(allTabs[ti]) });
    }
    var dialogInfo = [], canClose = false;
    for (var di = 0; di < dialogs.length; di++) {
      if (dismissible(dialogs[di])) canClose = true;
      if (di < 5) dialogInfo.push({ label: label(dialogs[di]).slice(0, 200), alert: dialogs[di].getAttribute('role') === 'alertdialog', close_button: closeButtons(dialogs[di]).length > 0 });
    }
    base.dismissible = canClose;
    base.chatsPanel = dialogs.length === 1 && chatsPanel(dialogs[0]);
    base.sellingTab = !dialog && sellingTab() !== null;
    base.layout = {
      landmarks: landmarks,
      tabs: tabInfo,
      dialogs: dialogInfo,
      thread_links: document.querySelectorAll('a[href*="/messages/t/"]').length,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
    return base;
  }
  if (arg.mode === 'latest') {
    // #374: brings the newest messages of the open thread into view: the scrolling holder of the message log named
    // arg.buyer · arg.title is moved to its bottom, where the chat box shows the newest messages. No input event is made;
    // nothing is clicked. Numbers only.
    if (block !== null || restricted) return { moved: false, why: 'blocked' };
    var nl = 'Messages in conversation titled ' + arg.buyer + SEP + arg.title, nfound = [];
    var nll = document.querySelectorAll(LOG);
    for (var n1 = 0; n1 < nll.length; n1++) if (clean(nll[n1].getAttribute('aria-label')) === nl) nfound.push(nll[n1]);
    if (nfound.length !== 1) return { moved: false, why: 'no_log' };
    var nsc = logScroller(nfound[0]);
    if (!nsc) return { moved: false, why: 'fits' };
    if (nsc.scrollTop + nsc.clientHeight >= nsc.scrollHeight - 1) return { moved: false, why: 'at_bottom' };
    nsc.scrollTop = nsc.scrollHeight;
    return { moved: true, why: 'moved' };
  }
  if (arg.mode === 'earlier') {
    // Brings the earlier part of the open thread into view: the scrolling holder of the message log named
    // arg.buyer · arg.title is moved to its top, which is where Facebook loads older messages (seen live 2026-12-05:
    // a chat box shows only the newest messages of a long conversation). No input event is made; nothing is clicked.
    // The answer says what was found (numbers only), for the read's notes.
    if (block !== null || restricted) return { moved: false, why: 'blocked' };
    var wl = 'Messages in conversation titled ' + arg.buyer + SEP + arg.title, found = [];
    var ll = document.querySelectorAll(LOG);
    for (var e1 = 0; e1 < ll.length; e1++) if (clean(ll[e1].getAttribute('aria-label')) === wl) found.push(ll[e1]);
    if (found.length !== 1) return { moved: false, why: 'no_log', logs: found.length };
    var at = found[0].querySelector(BUBBLE) || found[0];
    var depth = 0, tallest = 0;
    for (var up2 = at; up2 && up2 !== document.body; up2 = up2.parentElement) {
      depth++;
      var oy = getComputedStyle(up2).overflowY;
      if (up2.scrollHeight - up2.clientHeight > tallest) tallest = up2.scrollHeight - up2.clientHeight;
      if ((oy === 'auto' || oy === 'scroll') && up2.scrollHeight > up2.clientHeight + 4) {
        var was = Math.round(up2.scrollTop);
        var info = { depth: depth, top: was, height: up2.clientHeight, content: up2.scrollHeight, inside_log: found[0].contains(up2), overflow: oy };
        if (was <= 0) return Object.assign({ moved: false, why: 'at_top' }, info);
        up2.scrollTop = 0;
        return Object.assign({ moved: true, why: 'moved' }, info);
      }
    }
    return { moved: false, why: 'no_scroller', depth: depth, hidden_overflow: tallest };
  }
  if (arg.mode === 'top') {
    // #374 diagnostics for a thread left out as history_incomplete: what the open log and its box show besides the
    // messages, as fixed word categories, roles and counts only. Never a name, a message or an id leaves the page.
    if (block !== null || restricted) return { why: 'blocked' };
    var tw = 'Messages in conversation titled ' + arg.buyer + SEP + arg.title, tfound = [];
    var tlogs = document.querySelectorAll(LOG);
    for (var t1 = 0; t1 < tlogs.length; t1++) if (clean(tlogs[t1].getAttribute('aria-label')) === tw) tfound.push(tlogs[t1]);
    if (tfound.length !== 1) return { why: 'no_log', logs: tfound.length };
    var tlog = tfound[0];
    var tbox = tlog;
    while (tbox && tbox.querySelectorAll(HEAD).length === 0) tbox = tbox.parentElement;
    var cat = function (s) {
      if (/started this chat/i.test(s)) return 'started_this_chat';
      if (/view buyer profile/i.test(s)) return 'view_buyer_profile';
      if (/view (listing|seller)/i.test(s)) return 'view_listing';
      if (/now connected|now friends|say hi/i.test(s)) return 'connected';
      if (/^marketplace$/i.test(s)) return 'marketplace';
      if (/ · (buyer|seller)$/i.test(s)) return 'author_label';
      if (/^\$[\d,]+/.test(s)) return 'price';
      if (/^(today|yesterday|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|^\d{1,2}:\d{2} ?(am|pm)$/i.test(s)) return 'date_time';
      if (/^(sent|seen|delivered|sending)$/i.test(s)) return 'status';
      if (/mark as (pending|sold|available)|more options/i.test(s)) return 'seller_button';
      return 'other_' + Math.min(s.length, 200);
    };
    var firstB = tlog.querySelector(BUBBLE);
    var texts = function (rootEl, inLog) {
      var out = { above: [], after: 0, started: 0 };
      var walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      var tn;
      while ((tn = walker.nextNode())) {
        var tx = clean(tn.nodeValue);
        if (!tx) continue;
        var pe = tn.parentElement;
        if (!pe || pe.closest(BUBBLE) || pe.closest('[contenteditable]')) continue;
        if (!inLog && tlog.contains(pe)) continue;
        var c = cat(tx);
        if (c === 'started_this_chat') out.started++;
        var before = !firstB || (firstB.compareDocumentPosition(pe) & 2) !== 0;
        if (before && out.above.length < 16) out.above.push(c);
        else if (!before) out.after++;
      }
      return out;
    };
    var inLogTexts = texts(tlog, true);
    var boxTexts = tbox && tbox !== tlog ? texts(tbox, false) : null;
    var BRE = /^Enter, Message sent (.+?) by ([^:]+?)(?:: ([\s\S]*))?$/;
    var tbs = tlog.querySelectorAll(BUBBLE), shapes = [], startedB = { self: 0, buyer: 0, other: 0 };
    for (var tb = 0; tb < tbs.length; tb++) {
      var bm2 = BRE.exec(clean(tbs[tb].getAttribute('aria-label')));
      if (!bm2) { if (shapes.length < 4) shapes.push('unparsed'); continue; }
      var whoC = bm2[2] === 'You' ? 'self' : bm2[2] === arg.buyer ? 'buyer' : 'other';
      if (/started this chat/i.test(bm2[3] || '')) startedB[whoC]++;
      if (shapes.length < 4) shapes.push(whoC + ' @' + bm2[1].replace(/\d/g, '#').slice(0, 30) + ' len' + (bm2[3] || '').length);
    }
    var roles = {};
    var rel = tlog.querySelectorAll('[role]');
    for (var r1 = 0; r1 < rel.length; r1++) {
      if (firstB && (firstB.compareDocumentPosition(rel[r1]) & 2) === 0) break;
      var rn = rel[r1].getAttribute('role');
      roles[rn] = (roles[rn] || 0) + 1;
    }
    var linkKinds = function (rootEl) {
      var k = { item: 0, thread: 0, profile: 0, other: 0 };
      var as2 = rootEl.querySelectorAll('a[href]');
      for (var a2 = 0; a2 < as2.length; a2++) {
        if (as2[a2].closest(BUBBLE)) continue;
        var hf = as2[a2].getAttribute('href') || '';
        if (/\/marketplace\/item\//.test(hf)) k.item++;
        else if (/\/messages\/(e2ee\/)?t\//.test(hf)) k.thread++;
        else if (/^(https:\/\/www\.facebook\.com)?\/(profile\.php|[A-Za-z0-9.]{3,}\/?$)/.test(hf)) k.profile++;
        else k.other++;
      }
      return k;
    };
    var sc = firstB || tlog, scroller = null;
    for (var s1 = sc; s1 && s1 !== document.body; s1 = s1.parentElement) {
      var oy2 = getComputedStyle(s1).overflowY;
      if ((oy2 === 'auto' || oy2 === 'scroll') && s1.scrollHeight > s1.clientHeight + 4) { scroller = s1; break; }
    }
    var fbTop = firstB && scroller ? Math.round(firstB.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop) : null;
    return {
      bubbles: tbs.length,
      shapes: shapes,
      started_bubbles: startedB,
      log_above_first: inLogTexts.above,
      log_started_text: inLogTexts.started,
      log_texts_after: inLogTexts.after,
      log_roles_above_first: roles,
      log_links: linkKinds(tlog),
      box_above_first: boxTexts ? boxTexts.above : null,
      box_started_text: boxTexts ? boxTexts.started : null,
      box_links: tbox && tbox !== tlog ? linkKinds(tbox) : null,
      progressbar: !!(tbox || tlog).querySelector('[role="progressbar"]'),
      scroll: scroller ? { top: Math.round(scroller.scrollTop), height: scroller.clientHeight, content: scroller.scrollHeight, first_bubble_at: fbTop } : null,
    };
  }
  var want = arg.buyer + SEP + arg.title;
  var heads = [], others = 0;
  var hs = document.querySelectorAll(HEAD);
  for (var h = 0; h < hs.length; h++) { if (clean(hs[h].getAttribute('aria-label')) === 'Conversation titled ' + want) heads.push(hs[h]); else others++; }
  var logs = [];
  var lg = document.querySelectorAll(LOG);
  for (var g = 0; g < lg.length; g++) if (clean(lg[g].getAttribute('aria-label')) === 'Messages in conversation titled ' + want) logs.push(lg[g]);
  base.heads = heads.length; base.others = others; base.logs = logs.length; base.boxed = false;
  base.itemIds = []; base.prices = []; base.bubbles = []; base.unreadable = 0; base.threadIds = [];
  if (block !== null || restricted || heads.length !== 1 || logs.length !== 1) return base;
  var log = logs[0];
  var box = heads[0];
  while (box && !box.contains(log)) box = box.parentElement;
  if (!box || box.querySelectorAll(HEAD).length !== 1 || box.querySelectorAll(LOG).length !== 1) return base;
  base.boxed = true;
  base.startShown = startShown(log, box);
  base.scroll = logScroll(log);
  // Seen live 2026-12-04: a row of the Marketplace inbox opens its thread as a chat box on the inbox page and the
  // address stays /marketplace/inbox/. The thread's own id is then the one /messages/t/<id> link of that box, outside
  // the message log (a link a buyer sends is never read).
  var tls = box.querySelectorAll('a[href*="/messages/t/"]');
  for (var tl = 0; tl < tls.length; tl++) {
    if (log.contains(tls[tl]) || tls[tl].closest(BUBBLE)) continue;
    var tm = /\/messages\/t\/(\d{5,30})(\/|$|\?)/.exec(tls[tl].getAttribute('href') || '');
    if (tm && base.threadIds.indexOf(tm[1]) < 0) base.threadIds.push(tm[1]);
  }
  var links = box.querySelectorAll('a[href*="/marketplace/item/"]');
  for (var a = 0; a < links.length; a++) {
    if (log.contains(links[a]) || links[a].closest(BUBBLE)) continue;
    var im = /\/marketplace\/item\/(\d{5,30})(\/|$|\?)/.exec(links[a].getAttribute('href') || '');
    if (im && base.itemIds.indexOf(im[1]) < 0) base.itemIds.push(im[1]);
  }
  // The listing's price line beside the header, "<price> - <listing title>" (the recorded dock shows one). Only lines in
  // the thread's own box and outside the message log and the composer count: a buyer writing such a line is never read.
  var tail = ' - ' + arg.title;
  var pls = box.querySelectorAll(LINE);
  for (var pi = 0; pi < pls.length; pi++) {
    var pl = pls[pi];
    if (log.contains(pl) || pl.closest(BUBBLE) || pl.closest('[contenteditable]')) continue;
    var pt = clean(pl.textContent);
    if (pt.length <= tail.length || pt.slice(pt.length - tail.length) !== tail) continue;
    var pv = pt.slice(0, pt.length - tail.length);
    if (base.prices.indexOf(pv) < 0) base.prices.push(pv);
  }
  var BUBBLE_RE = /^Enter, Message sent (.+?) by ([^:]+?)(?:: ([\s\S]*))?$/;
  var bs = log.querySelectorAll(BUBBLE);
  for (var b = 0; b < bs.length; b++) {
    var el = bs[b];
    var outerB = el.parentElement ? el.parentElement.closest(BUBBLE) : null;
    if (outerB && log.contains(outerB)) continue;
    var bm = BUBBLE_RE.exec((el.getAttribute('aria-label') || '').replace(/ /g, ' '));
    if (!bm) { base.unreadable++; continue; }
    var fbId = null;
    var holder = el.closest('[data-message-id]');
    if (holder && log.contains(holder)) {
      var inside = holder.querySelectorAll(BUBBLE), only = true;
      for (var x = 0; x < inside.length; x++) if (inside[x] !== el && !el.contains(inside[x])) only = false;
      if (only) fbId = holder.getAttribute('data-message-id');
    }
    base.bubbles.push({ who: clean(bm[2]), when: clean(bm[1]), text: bm[3] === undefined ? '' : bm[3].trim(), fbId: fbId });
  }
  return base;
})`;

interface SnapBase {
  path: string;
  block: 'logged_out' | 'challenged' | null;
  restricted: boolean;
  dialog: boolean;
}

/** A link around or inside a row's line that would take the page away from the inbox (#374). */
type LinkKind = 'none' | 'profile' | 'item' | 'other';
const LINK_KINDS: readonly LinkKind[] = ['none', 'profile', 'item', 'other'];

interface Row {
  buyer: string;
  title: string | null;
  hrefId: string | null;
  /** The kind of link the row's first line sits inside or holds ('none' in pop-up mode). */
  headLink?: LinkKind;
  /** Which of the row's lines takes the click; -1 when every line leaves the inbox (row_links_away). */
  clickAt?: number;
}

export interface Bubble {
  who: string;
  when: string;
  text: string;
  fbId: string | null;
}

interface ThreadSnap extends SnapBase {
  heads: number;
  others: number;
  logs: number;
  boxed: boolean;
  itemIds: string[];
  /** The distinct price parts of the box's "<price> - <title>" lines, as shown (unparsed). */
  prices: string[];
  bubbles: Bubble[];
  unreadable: number;
  /** The distinct /messages/t/<id> links of the thread's own box, outside its message log. */
  threadIds: string[];
  /** Facebook's conversation header is drawn above the first message (START_SHOWN_SRC, #374). */
  startShown: boolean;
  /** #374: the log stands at its bottom, or the whole log is in view (LOG_SCROLL_SRC): the newest message is in view. */
  atBottom: boolean;
}

/** #374: at its bottom when nothing scrolls (null), or the scroller stands within BOTTOM_SLACK_PX of its end. */
export function scrollAtBottom(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (!isObj(v) || !isCount(v['top']) || !isCount(v['height']) || !isCount(v['content'])) return false;
  return v['top'] + v['height'] >= v['content'] - BOTTOM_SLACK_PX;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** The page's answer, shape-checked: anything unexpected counts as a failed snapshot, never as data. */
function snapBase(v: unknown): SnapBase | null {
  if (!isObj(v) || !isStr(v['path']) || typeof v['restricted'] !== 'boolean' || typeof v['dialog'] !== 'boolean') return null;
  const block = v['block'];
  if (block !== null && block !== 'logged_out' && block !== 'challenged') return null;
  return { path: v['path'], block, restricted: v['restricted'], dialog: v['dialog'] };
}

interface ListSnap extends SnapBase {
  main: boolean;
  tab: string;
  rows: Row[];
  /** A dismissible info dialog is open (one Close click would close it). Absent in an older answer: false. */
  dismissible: boolean;
  /** The only open dialog is the header's Messenger chats panel (a click beside it closes it). Absent in an older answer: false. */
  chatsPanel: boolean;
  /** Pop-up mode only: the panel ('closed', 'chats', 'marketplace'), and what there is to click. */
  popup?: { state: string; button: boolean; marketRow: boolean; panelRows: number; facebook: boolean };
  /** The main region has an unselected Selling tab, no tab named Selling is selected, and no dialog is open. */
  sellingTab: boolean;
  /** The raw structure for the layout record; only ever passed through sanitizeInboxLayout. */
  layout: Record<string, unknown>;
}

function listSnap(v: unknown): ListSnap | null {
  const b = snapBase(v);
  if (!b || !isObj(v) || typeof v['main'] !== 'boolean' || !isStr(v['tab']) || !Array.isArray(v['rows'])) return null;
  const rows: Row[] = [];
  for (const r of v['rows'] as unknown[]) {
    if (!isObj(r) || !isStr(r['buyer']) || !(r['title'] === null || isStr(r['title'])) || !(r['hrefId'] === null || isStr(r['hrefId']))) return null;
    const headLink = LINK_KINDS.includes(r['headLink'] as LinkKind) ? (r['headLink'] as LinkKind) : 'none';
    const clickAt = typeof r['clickAt'] === 'number' && Number.isInteger(r['clickAt']) ? r['clickAt'] : 0;
    rows.push({ buyer: r['buyer'], title: r['title'], hrefId: r['hrefId'], headLink, clickAt });
  }
  const layout = isObj(v['layout']) ? v['layout'] : {};
  const pv = v['popup'];
  const popup = isObj(pv) && isStr(pv['state'])
    ? { state: pv['state'], button: pv['button'] === true, marketRow: pv['marketRow'] === true, panelRows: typeof pv['panelRows'] === 'number' ? pv['panelRows'] : 0, facebook: pv['facebook'] === true }
    : undefined;
  return { ...b, main: v['main'], tab: v['tab'], rows, dismissible: v['dismissible'] === true, chatsPanel: v['chatsPanel'] === true, sellingTab: v['sellingTab'] === true, layout, ...(popup ? { popup } : {}) };
}

function threadSnap(v: unknown): ThreadSnap | null {
  const b = snapBase(v);
  if (!b || !isObj(v)) return null;
  const { heads, others, logs, boxed, itemIds, prices, bubbles, unreadable } = v;
  if (!isCount(heads) || !isCount(others) || !isCount(logs) || !isCount(unreadable) || typeof boxed !== 'boolean') return null;
  if (!Array.isArray(itemIds) || !itemIds.every((id) => isStr(id) && LISTING_ID_RE.test(id)) || !Array.isArray(bubbles)) return null;
  // The price is optional information: an answer without it is read as no price, never as a failed snapshot.
  const shown = Array.isArray(prices) && prices.every(isStr) ? (prices as string[]) : [];
  const out: Bubble[] = [];
  for (const x of bubbles as unknown[]) {
    if (!isObj(x) || !isStr(x['who']) || !isStr(x['when']) || !isStr(x['text']) || !(x['fbId'] === null || isStr(x['fbId']))) return null;
    out.push({ who: x['who'], when: x['when'], text: x['text'], fbId: x['fbId'] });
  }
  const tids = Array.isArray(v['threadIds']) && v['threadIds'].every((id) => isStr(id) && /^\d{5,30}$/.test(id)) ? (v['threadIds'] as string[]) : [];
  return { ...b, heads, others, logs, boxed, itemIds: itemIds as string[], prices: shown, bubbles: out, unreadable, threadIds: tids, startShown: v['startShown'] === true, atBottom: scrollAtBottom(v['scroll']) };
}

const snapshotExpr = (arg: Record<string, unknown>) => `(${SNAPSHOT_SRC})(${JSON.stringify({ ...arg, phrases: RESTRICTION_PHRASES, roles: INBOX_LANDMARK_ROLES })})`;

class Clock {
  private readonly end: number;
  constructor(totalMs: number) {
    this.end = Date.now() + totalMs;
  }
  /** The time left, 0 when none is. */
  remaining(): number {
    return Math.max(0, this.end - Date.now());
  }
  /** The time left, or a stop when none is. */
  left(): number {
    const ms = this.remaining();
    if (ms <= 0) throw new InboxUnavailableError('read_time_exhausted');
    return ms;
  }
}

/**
 * One page call, started by `start` (given the time left) and raced against that time: a page call that does not
 * answer (a busy or frozen renderer never answers an evaluate) ends the read with read_time_exhausted instead of
 * holding the account's executor. The clock is checked before the call is started, so once the time is spent nothing
 * more is asked of the page; and the call's outcome is handled from the moment it is started, so a call that fails
 * after the read stopped waiting is never an unhandled rejection (which would end the worker). The call is not retried
 * and not waited for; a late answer is dropped (`late` releases a late handle).
 */
async function bounded<T>(start: (ms: number) => Promise<T>, clock: Clock, late?: (v: T) => unknown): Promise<T> {
  const ms = clock.left(); // no time left: the call is never started
  const work = (async () => start(ms))(); // a call that throws at once is a rejection here, handled below
  let timedOut = false;
  work.then(
    (v) => {
      if (timedOut && late) Promise.resolve().then(() => late(v)).catch(() => undefined);
    },
    () => undefined,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new InboxUnavailableError('read_time_exhausted'));
    }, clock.remaining()); // starting the call may itself have used up the time
  });
  try {
    return await Promise.race([work, stop]);
  } finally {
    clearTimeout(timer);
  }
}

async function snapshot(page: Page, arg: Record<string, unknown>, clock: Clock): Promise<unknown> {
  try {
    return await bounded(() => page.evaluate(snapshotExpr(arg)), clock);
  } catch (err) {
    if (err instanceof InboxUnavailableError) throw err;
    return undefined; // a navigation in progress destroys the context: the next poll reads again
  }
}

/** A login or challenge page is a session stop, a restriction page a precondition stop; both end the whole read. */
function stopIfBlocked(b: SnapBase): void {
  if (b.block === 'logged_out') throw new SessionLostError('LOGGED_OUT');
  if (b.block === 'challenged') throw new SessionLostError('CHALLENGED');
  if (b.restricted) throw new FacebookAccountRestrictedError();
}

const onInbox = (path: string) => path === '/marketplace/inbox' || path.startsWith(INBOX_PATH);
const keyOf = (r: { buyer: string; title: string | null }) => JSON.stringify([r.buyer, r.title]);

/**
 * The stable id of a message with no Facebook id: "fbh:" + SHA-256 hex of the thread id, the direction, the position
 * and the text, where the position is how many earlier messages in this thread have the same direction and text (0 for
 * the first). The position counts from the start of the thread, so these ids are handed out only when the thread's
 * opening line is rendered (see buildThread); a thread read without its start is left out as history_incomplete. A
 * message with Facebook's own id is "fbm:<id>" instead. One thread uses one scheme: a thread where some messages carry
 * Facebook's id and others do not is left out as message_id_mixed, so no id depends on how a bubble happens to be
 * wrapped. docs/specs/FACEBOOK_INBOX.md has the rule and its limits.
 */
export function messageIdFor(threadId: string, direction: 'IN' | 'OUT', position: number, text: string): string {
  return `fbh:${sha256Hex(JSON.stringify(['fb-inbox-message-v1', threadId, direction, position, text]))}`;
}

/**
 * The buyer's newest message after our last reply, or null when we spoke last (or nobody spoke). Defined on a thread
 * this reader returned: those are only threads whose every message id is stable (read from the start of the thread, or
 * all carrying Facebook's own ids). A thread whose ids could not be proven stable is never returned (history_incomplete),
 * so no answer is ever given for it: that is the fail-closed case.
 */
export function newestUnansweredBuyerMessage(thread: InboxThread): InboxThread['messages'][number] | null {
  const last = thread.messages.at(-1);
  return last && last.direction === 'IN' ? last : null;
}

async function openInbox(page: Page, timing: InboxReadTiming, clock: Clock): Promise<void> {
  if (INBOX_VIA === 'popup') {
    // No page load when the tab is already on Facebook: the panel opens on any page. That includes the Marketplace inbox
    // page, where the inbox tab is parked (D87): reading there keeps the tab on it (#356). D70 used to load Facebook's
    // home from that page, which left the inbox tab off its page for good (parking never reloads a tab on Facebook).
    let here: URL | null = null;
    try {
      here = new URL(page.url());
    } catch {
      here = null;
    }
    if (here && here.hostname === FACEBOOK_HOST && here.pathname !== '/marketplace/') return;
    try {
      await bounded((ms) => page.goto(`${FACEBOOK_BASE_URL}/`, { waitUntil: 'domcontentloaded', timeout: Math.min(timing.navTimeoutMs, ms) }), clock);
    } catch (err) {
      if (err instanceof InboxUnavailableError) throw err;
      clock.left();
      throw new InboxUnavailableError('navigation_failed');
    }
    return;
  }
  try {
    await bounded((ms) => page.goto(INBOX_URL, { waitUntil: 'domcontentloaded', timeout: Math.min(timing.navTimeoutMs, ms) }), clock);
  } catch (err) {
    if (err instanceof InboxUnavailableError) throw err;
    clock.left();
    throw new InboxUnavailableError('navigation_failed');
  }
}

/**
 * One of the two list clicks (fix-inbox-layout-unsupported): the Close button of a dismissible dialog, or the Selling
 * tab. The page re-finds the target and arms the guard; false when it found none. A click that fails is not retried
 * (the next snapshot shows what happened).
 */
async function clickControl(page: Page, what: ControlWhat, timing: InboxReadTiming, clock: Clock, row?: { buyer: string; title: string }): Promise<boolean> {
  const el = await controlTarget(page, what, timing, clock, row);
  if (!el) return false;
  const before = shapeOf(page);
  try {
    await bounded((ms) => el.click({ timeout: Math.min(timing.clickTimeoutMs, ms) }), clock);
  } catch (err) {
    if (err instanceof InboxUnavailableError) throw err;
    clock.left();
  } finally {
    release(el);
    noteClick(page, what, before);
  }
  return true;
}

async function controlTarget(page: Page, what: ControlWhat, timing: InboxReadTiming, clock: Clock, row?: { buyer: string; title: string }): Promise<ElementHandle<Node> | null> {
  try {
    const expr = snapshotExpr({ mode: 'control', what, ms: timing.clickTimeoutMs + 1_000, ...(row ? { buyer: row.buyer, title: row.title } : {}) });
    const h = await bounded(() => page.evaluateHandle(expr), clock, (late) => late.dispose());
    const el = h.asElement();
    if (!el) release(h);
    return el;
  } catch (err) {
    if (err instanceof InboxUnavailableError) throw err;
    return null;
  }
}

/** What asking for a thread's earlier messages found: counts and sizes only, never a name or a message. */
export interface EarlierNote {
  tries: number;
  bubbles_first: number;
  bubbles_last: number;
  last: Record<string, string | number | boolean>;
}
function earlierNote(m: Record<string, unknown>): EarlierNote['last'] {
  const out: EarlierNote['last'] = {};
  for (const k of ['moved', 'why', 'depth', 'top', 'height', 'content', 'inside_log', 'overflow', 'hidden_overflow', 'logs']) {
    const v = m[k];
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 20);
  }
  return out;
}

/** How often one thread's earlier messages are asked for, and how long Facebook gets to show them each time. */
const MAX_EARLIER_LOADS = 8;
const EARLIER_SETTLE_MS = 1_200;

type ControlWhat = 'close' | 'selling' | 'away' | 'messenger' | 'marketplace' | 'closechat';

/**
 * Pop-up mode: the rows of the Marketplace list inside the Messenger panel, once two looks agree. Opens the panel (one
 * click on the header's button, at most twice per call) and its Marketplace row (one click, at most twice per call).
 * [] when the panel's chats hold no Marketplace row, or the Marketplace list stayed empty. A login, challenge or
 * restriction page wins over everything; another dialog in the way, or a panel that cannot be found, stops the read.
 */
async function readPopupRows(page: Page, timing: InboxReadTiming, clock: Clock): Promise<Row[]> {
  const deadline = Date.now() + Math.min(timing.capMs, clock.left());
  const clicks = { messenger: 0, marketplace: 0 };
  let lastKey: string | null = null;
  let reason: InboxUnavailableReason = 'page_error';
  for (;;) {
    if (page.isClosed()) throw new InboxUnavailableError('page_error');
    const s = listSnap(await snapshot(page, { mode: 'list' }, clock));
    if (s) {
      stopIfBlocked(s);
      const p = s.popup;
      // Any Facebook page, the Marketplace inbox page included (the parked inbox tab, D87, #356).
      if (!p || !p.facebook) throw new InboxUnavailableError('wrong_page');
      if (s.dialog) {
        reason = 'dialog_open';
        lastKey = null;
      } else if (p.state === 'closed') {
        reason = 'layout_unsupported';
        lastKey = null;
        if (p.button && clicks.messenger < 2 && (await clickControl(page, 'messenger', timing, clock))) clicks.messenger++;
      } else if (p.state === 'chats') {
        if (p.marketRow) {
          reason = 'layout_unsupported';
          lastKey = null;
          if (clicks.marketplace < 2 && (await clickControl(page, 'marketplace', timing, clock))) clicks.marketplace++;
        } else {
          // The chats are there and none of them is the Marketplace row: this account has no Marketplace chats.
          reason = 'list_not_rendered';
          const key = `no-marketplace:${p.panelRows}`;
          if (p.panelRows > 0 && key === lastKey) return [];
          lastKey = key;
        }
      } else {
        reason = 'list_not_rendered';
        const key = JSON.stringify(s.rows);
        if (s.rows.length > 0 && key === lastKey) return s.rows;
        lastKey = key;
      }
    } else reason = 'page_error';
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  clock.left();
  if (reason === 'list_not_rendered' && lastKey === '[]') return [];
  throw new InboxUnavailableError(reason);
}

const MAX_DIALOG_CLOSES = 2;
const MAX_TAB_CLICKS = 1;

/**
 * The inbox rows once the list holds still (two snapshots alike with at least one row), or [] when the list stayed
 * empty for the whole window. A login, challenge or restriction page wins over everything; a page that is not the inbox
 * stops at once; an open dialog, a missing main region or a tab other than Selling stops after the window. Before
 * that, a dismissible info dialog is closed (at most twice) and an unselected Selling tab is clicked (at most once), a
 * dialog always first. A layout stop carries the structural record of the last snapshot.
 */
async function readRows(page: Page, timing: InboxReadTiming, clock: Clock): Promise<Row[]> {
  if (INBOX_VIA === 'popup') return readPopupRows(page, timing, clock);
  const deadline = Date.now() + Math.min(timing.capMs, clock.left());
  let lastKey: string | null = null;
  let reason: InboxUnavailableReason = 'page_error';
  let emptyThroughout = true;
  let last: ListSnap | null = null;
  const clicks = { selling_tab: 0, dialog_close: 0 };
  const stop = (why: InboxUnavailableReason, s: ListSnap | null): InboxUnavailableError => {
    const layout = s && isInboxLayoutReadReason(why) ? sanitizeInboxLayout({ ...s.layout, read_reason: why, path: s.path, rows: s.rows.length, clicks }) : null;
    return new InboxUnavailableError(why, layout ?? undefined);
  };
  for (;;) {
    if (page.isClosed()) throw new InboxUnavailableError('page_error');
    const s = listSnap(await snapshot(page, { mode: 'list' }, clock));
    if (!s) {
      reason = 'page_error';
      emptyThroughout = false;
    } else {
      last = s;
      stopIfBlocked(s);
      if (!onInbox(s.path)) throw stop('wrong_page', s);
      let clicked = false;
      if (s.dismissible && clicks.dialog_close < MAX_DIALOG_CLOSES) {
        clicked = await clickControl(page, 'close', timing, clock);
        if (clicked) clicks.dialog_close++;
      } else if (s.chatsPanel && clicks.dialog_close < MAX_DIALOG_CLOSES) {
        clicked = await clickControl(page, 'away', timing, clock);
        clicks.dialog_close++;
      } else if (!s.dialog && s.sellingTab && clicks.selling_tab < MAX_TAB_CLICKS) {
        clicked = await clickControl(page, 'selling', timing, clock);
        if (clicked) clicks.selling_tab++;
      }
      if (clicked) {
        // The page changes after the click: the list is read afresh (an empty Selling list is still an empty inbox).
        lastKey = null;
        reason = s.dialog ? 'dialog_open' : 'layout_unsupported';
        emptyThroughout = true;
      } else {
        if (s.dialog) reason = 'dialog_open';
        else if (!s.main || s.tab !== 'selling') reason = 'layout_unsupported';
        else {
          reason = 'list_not_rendered';
          if (s.rows.length > 0) emptyThroughout = false;
          const key = JSON.stringify(s.rows);
          if (s.rows.length > 0 && key === lastKey) return s.rows;
          lastKey = key;
        }
        if (reason !== 'list_not_rendered') emptyThroughout = false;
      }
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  clock.left();
  if (emptyThroughout && reason === 'list_not_rendered' && lastKey === '[]') return [];
  throw stop(reason, reason === 'page_error' ? null : last);
}

type ThreadOutcome = { ok: true; threadUrlId: string; snap: ThreadSnap } | { ok: false; skip: InboxSkipReason; seen?: ThreadSnap };

/**
 * After the click: the thread's own address and its checked dock, once two snapshots agree. The header and the message
 * log must both name exactly this row's buyer · title, once, inside one box that holds no other thread.
 */
async function readOpenedThread(page: Page, row: Row & { title: string }, timing: InboxReadTiming, clock: Clock): Promise<ThreadOutcome> {
  const deadline = Date.now() + Math.min(timing.capMs, clock.left());
  let last: string | null = null;
  let skip: InboxSkipReason = 'thread_not_opened';
  let seen: ThreadSnap | undefined;
  for (;;) {
    if (page.isClosed()) throw new InboxUnavailableError('page_error');
    const s = threadSnap(await snapshot(page, { mode: 'thread', buyer: row.buyer, title: row.title }, clock));
    if (s) {
      seen = s;
      stopIfBlocked(s);
      // The thread's id: the page's own address, or (a chat box on the inbox page) the one thread link of its box.
      // Seen live 2026-12-04: a row of the real Marketplace inbox opens its thread as a chat box on the inbox page; the
      // address stays /marketplace/inbox/ and neither the row nor the box links the thread. Such a thread is named by
      // its listing and its buyer (dockThreadKey); the box's own thread link is used when there is exactly one.
      const fromPath = THREAD_PATH_RE.exec(s.path)?.[1] ?? null;
      const inDock = fromPath === null && (INBOX_PATH_RE.test(s.path) || INBOX_VIA === 'popup') && s.heads === 1 && s.logs === 1 && s.boxed && s.threadIds.length <= 1;
      const urlId = fromPath ?? (inDock ? (s.threadIds[0] ?? dockThreadKey(row.buyer)) : null);
      const m = urlId === null ? null : ([urlId, urlId] as const);
      if (!m) skip = 'thread_not_opened';
      else if (row.hrefId !== null && row.hrefId !== m[1]) return { ok: false, skip: 'identity_mismatch' };
      else if (s.dialog) skip = 'thread_not_rendered';
      else if (s.heads > 1 || s.logs > 1) skip = 'ambiguous_thread';
      else if (s.heads === 0 && s.others > 0) skip = 'identity_mismatch';
      else if (s.heads === 0 || s.logs === 0) skip = 'thread_not_rendered';
      else if (!s.boxed) skip = 'ambiguous_thread';
      else if (s.unreadable > 0) skip = 'message_unreadable';
      else {
        const key = JSON.stringify([m[1], s.itemIds, s.bubbles]);
        if (key === last) return { ok: true, threadUrlId: m[1]!, snap: s };
        last = key;
        skip = 'thread_not_rendered';
      }
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  clock.left();
  if (page.isClosed()) throw new InboxUnavailableError('page_error'); // closed while the last answer was awaited
  return { ok: false, skip, ...(seen ? { seen } : {}) };
}

/**
 * The thread part of a chat-box thread's id (fb:<listing id>:<this>): "b" + 32 hex of the buyer's name as the row and
 * the header show it. With the listing id it names one conversation: two rows with the same buyer and listing title
 * are never read (ambiguous_row). A buyer who changes their Facebook name starts a new lead; that is the known limit.
 */
export function dockThreadKey(buyer: string): string {
  return `b${sha256Hex(JSON.stringify(['fb-dock-thread-v1', buyer])).slice(0, 32)}`;
}

/** Counts only, for the log: what a thread that was opened but left out looked like. */
function threadShape(buyer: string, s: ThreadSnap) {
  let self = 0, fromBuyer = 0, other = 0, empty = 0, withId = 0;
  for (const b of s.bubbles) {
    if (b.who === SELF_NAME) self++;
    else if (b.who === buyer) fromBuyer++;
    else other++;
    if (b.text === '') empty++;
    if (b.fbId !== null) withId++;
  }
  const started = s.bubbles.find((b) => b.text !== '');
  const firstFrom = !started ? 'none' : started.who === SELF_NAME ? 'self' : started.who === buyer ? 'buyer' : 'other';
  return { first_from: firstFrom, item_ids: s.itemIds.length, bubbles: s.bubbles.length, self, buyer: fromBuyer, other, empty, with_fb_id: withId, unreadable: s.unreadable, starts_with_opening_line: !!started && started.text === `${started.who}${STARTED_SUFFIX}`, start_shown: s.startShown };
}

/** The checked thread as an InboxThread, or the reason it is left out. */
/** One message of a thread as read, before its id is given. */
export interface Kept {
  direction: 'IN' | 'OUT';
  text: string;
  when: string;
  fbId: string | null;
}

/** The thread's messages as read (attachments, Facebook's opening line and repeats of one Facebook id left out). */
function keptOf(row: { buyer: string }, s: Pick<ThreadSnap, 'itemIds' | 'bubbles' | 'startShown'>): { itemId: string; kept: Kept[]; fromStart: boolean } | { skip: InboxSkipReason } {
  if (s.itemIds.length === 0) return { skip: 'no_listing' };
  if (s.itemIds.length > 1) return { skip: 'ambiguous_listing' };
  const itemId = s.itemIds[0]!;
  const kept: Kept[] = [];
  const byFbId = new Map<string, string>();
  let sawText = false;
  let fromStart = s.startShown;
  for (const b of s.bubbles) {
    if (b.who !== SELF_NAME && b.who !== row.buyer) return { skip: 'unknown_author' };
    const direction = b.who === SELF_NAME ? 'OUT' : 'IN';
    // An attachment or the listing card: not read. Without text, or with only Facebook's attachment label (#374, live
    // 2026-12-08: "One rich content attachment attached"), which nobody wrote.
    if (b.text === '' || isAttachmentLabel(b.text)) continue;
    const first = !sawText;
    sawText = true;
    // The salesperson's own opening line: the chat was started from this account, so the other person is not a buyer
    // writing about one of our listings. Never answered automatically (#374, seen live 2026-12-07).
    if (first && direction === 'OUT' && b.text === `${SELF_NAME}${STARTED_SUFFIX}`) return { skip: 'self_started' };
    if (direction === 'IN' && b.text === `${b.who}${STARTED_SUFFIX}`) {
      // Facebook's opening line, nobody's words. As the log's first text it shows the start of the thread is rendered
      // (UNVERIFIED live; in the recorded dock it is a bubble like any other).
      if (first) fromStart = true;
      continue;
    }
    if (b.text.length > MAX_BODY) return { skip: 'message_too_long' };
    const fbId = b.fbId !== null && FB_MESSAGE_ID_RE.test(b.fbId) ? b.fbId : null;
    if (fbId !== null) {
      const seen = byFbId.get(fbId);
      if (seen !== undefined) {
        if (seen !== `${direction}\u0000${b.text}`) return { skip: 'message_conflict' };
        continue; // the same message rendered twice
      }
      byFbId.set(fbId, `${direction}\u0000${b.text}`);
    }
    kept.push({ direction, text: b.text, when: b.when, fbId });
  }
  return { itemId, kept, fromStart };
}

/** What a read of the log at its bottom (the newest messages) and the box's memory add to building a thread (#374). */
export interface BuildContext {
  /** The newest messages of the same thread, read with its log at its bottom (only when this read is not). */
  bottom?: Kept[];
  memory?: ChatMemory;
}

type IdMessage = InboxThread['messages'][number];
/** A built thread, and (hashed ids only) the whole thread as the box is to remember it once the thread is reported. */
export type BuiltThread = { thread: InboxThread; how: 'full' | 'joined' | 'placed' | 'fb_ids'; remember?: Remembered[] } | { skip: InboxSkipReason };

const msgOf = (k: Kept, id: string): IdMessage => ({ external_message_id: id, direction: k.direction, body: k.text, sent_at: k.when === '' ? null : k.when.slice(0, 64) });
const fpOf = (threadId: string) => (k: Pick<Kept, 'direction' | 'text'>) => fingerprint(threadId, k.direction, k.text);

/**
 * The hashed ids of `window` placed after `before` (remembered messages of the same thread, from its start): each
 * position counts the same direction and text from the start of the thread, as a read from its start would.
 */
function idsAfter(threadId: string, before: readonly { fp: string }[], window: readonly Kept[]): string[] {
  const counts = new Map<string, number>();
  for (const b of before) counts.set(b.fp, (counts.get(b.fp) ?? 0) + 1);
  const fp = fpOf(threadId);
  return window.map((k) => {
    const f = fp(k);
    const position = counts.get(f) ?? 0;
    counts.set(f, position + 1);
    return messageIdFor(threadId, k.direction, position, k.text);
  });
}

/**
 * A thread's messages with their ids, or why it is left out. A hashed id's position counts from the start of the
 * thread; counted from whatever part of the history is in view, a new message could take an older message's id (lost
 * at ingest, never answered) or an answered message a new id (answered twice). So a thread is read only
 * - (fb_ids) when every message carries Facebook's own id;
 * - (full) from its start, with its log at its bottom or wholly in view, so the newest message is in view too;
 * - (joined, #374) from its start with its log moved up, joined to its newest messages read at its bottom
 *   (ctx.bottom), where the two share at least MIN_OVERLAP messages in exactly one way;
 * - (placed, #374) at its bottom without its start, the newest messages placed onto what this box remembers of the
 *   thread from an earlier full read (ctx.memory), in exactly one way. Only these newest messages are reported: the
 *   cloud already holds the earlier ones under the same ids.
 * A read from the start whose log is not at its bottom is never the whole thread (live 2026-12-08 22:12Z: such a read
 * missed the buyer's two newest messages and took our older reply for the latest message).
 */
function buildThread(row: { buyer: string }, threadUrlId: string, s: Pick<ThreadSnap, 'itemIds' | 'bubbles' | 'startShown' | 'atBottom'>, ctx: BuildContext = {}): BuiltThread {
  const k = keptOf(row, s);
  if ('skip' in k) return k;
  const { itemId, kept, fromStart } = k;
  const threadId = `fb:${itemId}:${threadUrlId}`;
  const thread = (messages: IdMessage[]): InboxThread => ({ external_thread_id: threadId, external_listing_id: itemId, buyer_handle: row.buyer, messages: messages.slice(-MAX_MESSAGES) });
  // One id scheme per thread. Whether a bubble's Facebook id is found depends on how the bubble is wrapped (an id on a
  // holder that also holds another bubble is not used), so in a mixed thread one message could be fbm: on one read and
  // fbh: on the next: ingested twice, answered twice. Such a thread is left out.
  if (kept.length > 0 && kept.every((m) => m.fbId !== null)) return { thread: thread(kept.map((m) => msgOf(m, `fbm:${m.fbId}`))), how: 'fb_ids' };
  if (kept.some((m) => m.fbId !== null)) return { skip: fromStart ? 'message_id_mixed' : 'history_incomplete' };
  const fp = fpOf(threadId);
  const remember = (all: readonly Kept[], ids: readonly string[], prefix: readonly Remembered[] = []): Remembered[] => [...prefix, ...all.map((m, i) => ({ fp: fp(m), id: ids[i]!, d: m.direction }))];
  if (fromStart && s.atBottom) {
    const ids = idsAfter(threadId, [], kept);
    return { thread: thread(kept.map((m, i) => msgOf(m, ids[i]!))), how: 'full', remember: remember(kept, ids) };
  }
  if (fromStart && ctx.bottom && ctx.bottom.length > 0 && ctx.bottom.every((m) => m.fbId === null)) {
    const j = placeWindow(kept.map(fp), ctx.bottom.map(fp));
    if (j === null) return { skip: 'history_incomplete' };
    const all = [...kept.slice(0, j), ...ctx.bottom];
    const ids = idsAfter(threadId, [], all);
    return { thread: thread(all.map((m, i) => msgOf(m, ids[i]!))), how: 'joined', remember: remember(all, ids) };
  }
  if (!fromStart && s.atBottom && kept.length > 0) {
    const known = ctx.memory?.get(threadId) ?? null;
    if (known === null) return { skip: 'history_incomplete' };
    const j = placeWindow(known.map((m) => m.fp), kept.map(fp));
    if (j === null) return { skip: 'history_unplaced' };
    const before = known.slice(0, j);
    const ids = idsAfter(threadId, before, kept);
    // The messages in common must carry the ids they were remembered with; anything else is a memory not to trust.
    for (let i = 0; j + i < known.length; i++) if (known[j + i]!.id !== ids[i] || known[j + i]!.d !== kept[i]!.direction) return { skip: 'history_unplaced' };
    return { thread: thread(kept.map((m, i) => msgOf(m, ids[i]!))), how: 'placed', remember: remember(kept, ids, before) };
  }
  if (kept.length === 0) return { thread: thread([]), how: 'full' };
  return { skip: 'history_incomplete' };
}

/**
 * The first line (buyer · title) of the live row at `index`, only while the row still shows exactly this buyer ·
 * title; null otherwise. Picking it arms the in-page one-click guard for `guardMs` (see SNAPSHOT_SRC).
 */
async function pickLine(page: Page, index: number, row: { buyer: string; title: string }, guardMs: number, clock: Clock): Promise<ElementHandle<Node> | null> {
  try {
    const expr = snapshotExpr({ mode: 'pick', index, buyer: row.buyer, title: row.title, ms: guardMs });
    const h = await bounded(() => page.evaluateHandle(expr), clock, (late) => late.dispose());
    const el = h.asElement();
    if (!el) release(h);
    return el;
  } catch (err) {
    if (err instanceof InboxUnavailableError) throw err;
    return null;
  }
}

/** Lets go of a page handle without waiting on the page (a busy renderer must not hold the read). */
function release(h: { dispose(): Promise<void> }): void {
  h.dispose().catch(() => undefined);
}

/**
 * Reads the account's Marketplace inbox on `page` (the account's own signed-in context). Throws SessionLostError
 * (LOGGED_OUT, CHALLENGED) or FacebookAccountRestrictedError as soon as such a page shows, InboxUnavailableError when
 * the inbox as a whole cannot be read; a thread whose identity is unclear is left out with a code, never guessed.
 */
export async function readFacebookInbox(page: Page, timing: InboxReadTiming = DEFAULT_INBOX_READ_TIMING, memory?: ChatMemory): Promise<InboxReadResult> {
  const notes: InboxReadNotes = { not_opened: [], left_out: [], moves: [], long: { full: 0, joined: 0, placed: 0, unplaced: 0, to_bottom: 0 } };
  const start = shapeOf(page);
  MOVES.set(page, notes.moves!);
  LAST_PATH.set(page, start);
  try {
    return await readFacebookInboxWith(page, timing, notes, memory);
  } finally {
    const end = shapeOf(page);
    if (end !== start) notes.moves!.push({ what: 'read', before: start, after: end });
    MOVES.delete(page);
    LAST_PATH.delete(page);
  }
}

async function readFacebookInboxWith(page: Page, timing: InboxReadTiming, notes: InboxReadNotes, memory: ChatMemory | undefined): Promise<InboxReadResult> {
  const clock = new Clock(timing.totalMs);
  const long = notes.long!;
  const result: InboxReadResult = { threads: [], listing_titles: {}, skipped: [] };
  READ_NOTES.set(result, notes);
  await openInbox(page, timing, clock);
  clock.left();
  let rows = await readRows(page, timing, clock);
  const total = rows.length;
  const planned = rows.slice(0, Math.max(0, timing.maxThreads));
  const keyCount = new Map<string, number>();
  for (const r of rows) keyCount.set(keyOf(r), (keyCount.get(keyOf(r)) ?? 0) + 1);
  const seenThreads = new Set<string>();
  let fresh = true;
  for (const want of planned) {
    if (want.title === null) {
      result.skipped.push('no_listing');
      continue;
    }
    if (want.buyer === '' || want.buyer === SELF_NAME || want.buyer.length > MAX_NAME) {
      result.skipped.push('ambiguous_buyer');
      continue;
    }
    if ((keyCount.get(keyOf(want)) ?? 0) !== 1 || want.hrefId === 'conflict') {
      result.skipped.push('ambiguous_row');
      continue;
    }
    if (!fresh) {
      await openInbox(page, timing, clock);
      rows = await readRows(page, timing, clock);
    }
    fresh = false;
    const at = rows.findIndex((r) => keyOf(r) === keyOf(want));
    if (at < 0 || rows.filter((r) => keyOf(r) === keyOf(want)).length !== 1) {
      result.skipped.push('row_moved');
      continue;
    }
    const row = { ...rows[at]!, title: want.title };
    if (row.clickAt === -1) {
      result.skipped.push('row_links_away');
      continue;
    }
    const line = await pickLine(page, at, row, timing.clickTimeoutMs + 1_000, clock);
    if (!line) {
      result.skipped.push('row_moved');
      continue;
    }
    const beforeRow = shapeOf(page);
    try {
      // The one click this reader makes: open the thread, on the row's first line. A mouse click, no keyboard, no retry.
      await bounded((ms) => line.click({ timeout: Math.min(timing.clickTimeoutMs, ms) }), clock);
    } catch (err) {
      if (err instanceof InboxUnavailableError) throw err;
      // A failed click may still have landed: Playwright ends a click with one more call into the page it clicked, and
      // when the opened thread already holds the renderer busy that call waits out the click's timeout (a TimeoutError;
      // seen on loaded CI). So the page is read as after any click: a busy renderer then ends the read with
      // read_time_exhausted, a closed page with page_error, a thread that did open is read with every identity check,
      // and a page still on the inbox is thread_not_opened after the window. Nothing is clicked again.
      clock.left();
    } finally {
      release(line);
      noteClick(page, `row${at}`, beforeRow);
    }
    let opened = await readOpenedThread(page, row, timing, clock);
    // #374: the newest messages first. A log that does not stand at its bottom is moved there (a scroll, no input event)
    // and the thread is read again, so the buyer's newest message is in view.
    if (opened.ok && !opened.snap.atBottom) {
      const moved = await snapshot(page, { mode: 'latest', buyer: row.buyer, title: row.title }, clock);
      if (isObj(moved) && moved['moved'] === true) {
        long.to_bottom++;
        await sleep(Math.min(EARLIER_SETTLE_MS, clock.left()));
        const again = await readOpenedThread(page, row, timing, clock);
        if (again.ok) opened = again;
      }
    }
    // The newest messages as read at the bottom, to be joined to the start of the thread when its log is moved up.
    let ctx: BuildContext = memory ? { memory } : {};
    if (opened.ok && opened.snap.atBottom) {
      const atEnd = keptOf(row, opened.snap);
      if (!('skip' in atEnd)) ctx = { ...ctx, bottom: atEnd.kept };
    }
    let earlier: EarlierNote | undefined;
    let unplaced = false;
    // A long conversation shows only its newest messages (seen live 2026-12-05: two of four conversations were left out
    // as history_incomplete). The log is moved to its top, where Facebook loads the earlier part, and the thread is read
    // again, until its start is in view and joins its newest messages, nothing changes, or MAX_EARLIER_LOADS is reached.
    // Also when the newest messages did not fit what the box remembers: a join then replaces that memory.
    for (let loads = 0; opened.ok && loads < MAX_EARLIER_LOADS; loads++) {
      const tried = buildThread(row, opened.threadUrlId, opened.snap, ctx);
      if ('skip' in tried && tried.skip === 'history_unplaced') unplaced = true;
      if (!('skip' in tried) || (tried.skip !== 'history_incomplete' && tried.skip !== 'history_unplaced')) break;
      const before = opened.snap.bubbles.length;
      const beforeKey = JSON.stringify(opened.snap.bubbles);
      const moved = await snapshot(page, { mode: 'earlier', buyer: row.buyer, title: row.title }, clock);
      const m = typeof moved === 'object' && moved !== null ? (moved as Record<string, unknown>) : {};
      earlier = { tries: loads + 1, bubbles_first: earlier?.bubbles_first ?? before, bubbles_last: before, last: earlierNote(m) };
      if (m['moved'] !== true) break;
      await sleep(Math.min(EARLIER_SETTLE_MS, clock.left()));
      const again = await readOpenedThread(page, row, timing, clock);
      if (!again.ok) break; // the read that was good stands; it is left out below as before
      opened = again;
      earlier.bubbles_last = again.snap.bubbles.length;
      // Nothing new came. (A count alone is no measure: the box drops its newest messages as it draws earlier ones.)
      if (JSON.stringify(again.snap.bubbles) === beforeKey) break;
    }
    // #374 diagnostics: a thread about to be left out as history_incomplete is looked at once more, while its box is open.
    let top: Record<string, unknown> | undefined;
    if (opened.ok && notes.left_out.length < 5) {
      const pre = buildThread(row, opened.threadUrlId, opened.snap, ctx);
      if ('skip' in pre && pre.skip === 'history_incomplete') {
        const t = await snapshot(page, { mode: 'top', buyer: row.buyer, title: row.title }, clock).catch(() => undefined);
        if (typeof t === 'object' && t !== null) top = t as Record<string, unknown>;
      }
    }
    // Pop-up mode: the chat box is closed again with its own Close button (one click; when the button is not found
    // the box stays, as it does after a person reads a chat), so boxes do not pile up over the page.
    if (INBOX_VIA === 'popup' && !page.isClosed()) await clickControl(page, 'closechat', timing, clock, row).catch(() => false);
    if (!opened.ok) {
      result.skipped.push(opened.skip);
      if (opened.skip === 'thread_not_opened' && opened.seen && notes.not_opened.length < 5) {
        const o = opened.seen;
        // pathShape: a profile's address is logged as /<profile>/, never its name.
        notes.not_opened.push({ path_shape: pathShape(`https://${FACEBOOK_HOST}${o.path}`), dialog: o.dialog, heads: o.heads, others: o.others, logs: o.logs, row_has_thread_link: row.hrefId !== null, boxed: o.boxed, box_thread_links: o.threadIds.length, head_link: row.headLink ?? 'none', click_line: row.clickAt ?? 0 });
      }
      continue;
    }
    const built = buildThread(row, opened.threadUrlId, opened.snap, ctx);
    if ('skip' in built) {
      result.skipped.push(built.skip);
      if (unplaced) long.unplaced++;
      if (notes.left_out.length < 5) notes.left_out.push({ skip: built.skip, ...threadShape(row.buyer, opened.snap), ...(earlier ? { earlier } : {}), ...(top ? { top } : {}) });
      continue;
    }
    if (seenThreads.has(built.thread.external_thread_id)) {
      result.skipped.push('duplicate_thread');
      continue;
    }
    seenThreads.add(built.thread.external_thread_id);
    result.threads.push(built.thread);
    if (built.how !== 'fb_ids') long[built.how]++;
    // Remembered as reported. (Should the report then fail, a later read still places the newest messages; only messages
    // that scrolled out of the box's view in between would never reach the cloud.)
    if (memory && built.remember) memory.set(built.thread.external_thread_id, built.remember);
    result.listing_titles[built.thread.external_thread_id] = row.title;
    const cents = priceCents(opened.snap.prices);
    if (cents !== null) (result.listing_prices ??= {})[built.thread.external_thread_id] = cents;
  }
  if (total > planned.length) result.skipped.push('over_thread_limit');
  // A page that closed during the read never yields a result: what was skipped may be skipped only because of that.
  if (page.isClosed()) throw new InboxUnavailableError('page_error');
  return result;
}

/**
 * For the reply sender (the real inbox opens a thread only from its row, seen live 2026-12-04): the inbox's rows that
 * name one buyer and one listing title, each only once (the rows the reader itself would open). Opens the inbox.
 * Throws InboxUnavailableError, SessionLostError or FacebookAccountRestrictedError exactly as readFacebookInbox does.
 */
export async function inboxRowsFor(page: Page, timing: InboxReadTiming, totalMs: number): Promise<{ buyer: string; title: string }[]> {
  const clock = new Clock(totalMs);
  await openInbox(page, timing, clock);
  clock.left();
  const rows = await readRows(page, timing, clock);
  const keyCount = new Map<string, number>();
  for (const r of rows) keyCount.set(keyOf(r), (keyCount.get(keyOf(r)) ?? 0) + 1);
  const out: { buyer: string; title: string }[] = [];
  for (const r of rows) {
    if (r.title === null || r.buyer === '' || r.buyer === SELF_NAME || r.buyer.length > MAX_NAME) continue;
    if ((keyCount.get(keyOf(r)) ?? 0) !== 1 || r.hrefId === 'conflict') continue;
    out.push({ buyer: r.buyer, title: r.title });
  }
  return out;
}

/**
 * Opens the inbox again and makes the reader's one click on the row that shows exactly this buyer · title (the same
 * pick and guard as the read). False when the row is not there once any more, or could not be picked. A click that
 * fails may still have landed: the caller reads the page either way and decides from what it shows.
 */
export async function openInboxRow(page: Page, row: { buyer: string; title: string }, timing: InboxReadTiming, totalMs: number): Promise<boolean> {
  const clock = new Clock(totalMs);
  await openInbox(page, timing, clock);
  clock.left();
  const rows = await readRows(page, timing, clock);
  const at = rows.findIndex((r) => keyOf(r) === keyOf(row));
  if (at < 0 || rows.filter((r) => keyOf(r) === keyOf(row)).length !== 1) return false;
  const line = await pickLine(page, at, row, timing.clickTimeoutMs + 1_000, clock);
  if (!line) return false;
  try {
    await bounded((ms) => line.click({ timeout: Math.min(timing.clickTimeoutMs, ms) }), clock);
  } catch (err) {
    if (err instanceof InboxUnavailableError) throw err;
    clock.left();
  } finally {
    release(line);
  }
  return true;
}

/**
 * For the reply sender (#374, live 2026-12-07 18:59Z: a reply's check refused a long chat as history_incomplete that
 * the read had read in full): the reader's own step to the start of a long conversation. The scrolling holder of the
 * open log named buyer · title is moved to its top, where Facebook loads the earlier messages. No input event is made;
 * nothing is clicked. True when the log was moved (Facebook then needs a moment, EARLIER_SETTLE_MS, to show them).
 */
export async function moveLogToTop(page: Page, buyer: string, title: string, totalMs: number): Promise<boolean> {
  try {
    const m = await snapshot(page, { mode: 'earlier', buyer, title }, new Clock(totalMs));
    return typeof m === 'object' && m !== null && (m as Record<string, unknown>)['moved'] === true;
  } catch {
    return false; // the time is spent: the caller's own clock ends its read
  }
}
export { MAX_EARLIER_LOADS, EARLIER_SETTLE_MS };

/**
 * For the reply sender (#374): the open log named buyer · title moved to its bottom, where the chat box shows the
 * newest messages. A scroll only; nothing is clicked. True when it was moved (Facebook then needs EARLIER_SETTLE_MS).
 */
export async function moveLogToBottom(page: Page, buyer: string, title: string, totalMs: number): Promise<boolean> {
  try {
    const m = await snapshot(page, { mode: 'latest', buyer, title }, new Clock(totalMs));
    return isObj(m) && m['moved'] === true;
  } catch {
    return false;
  }
}

/** One message of a thread for the reply sender: its id, direction and fingerprint (fingerprint(), never its text). */
export interface ReplyThreadMessage {
  external_message_id: string;
  direction: 'IN' | 'OUT';
  fp: string;
}

/**
 * For the reply sender (#374): the whole thread as far as the box knows it, by the reader's own rules (buildThread):
 * read from its start at its bottom, joined from its start and its newest messages (ctx.bottom), or its newest
 * messages placed onto the box's memory (ctx.memory; the messages before them as remembered). Or the reader's skip code.
 */
export function replyThreadMessages(itemId: string, urlId: string, buyer: string, snap: { bubbles: Bubble[]; startShown: boolean; atBottom: boolean }, ctx: BuildContext): { messages: ReplyThreadMessage[] } | { code: InboxSkipReason } {
  const b = buildThread({ buyer }, urlId, { itemIds: [itemId], ...snap }, ctx);
  if ('skip' in b) return { code: b.skip };
  if (b.remember) return { messages: b.remember.map((r) => ({ external_message_id: r.id, direction: r.d, fp: r.fp })) };
  const threadId = b.thread.external_thread_id;
  return { messages: b.thread.messages.map((m) => ({ external_message_id: m.external_message_id, direction: m.direction, fp: fingerprint(threadId, m.direction, m.body) })) };
}

/** For the reply sender: the newest messages of a snapshot at its log's bottom, to join to its start later; else undefined. */
export function bottomOf(buyer: string, snap: { bubbles: Bubble[]; startShown: boolean; atBottom: boolean }): Kept[] | undefined {
  if (!snap.atBottom) return undefined;
  const k = keptOf({ buyer }, { itemIds: ['0'], ...snap });
  return 'skip' in k ? undefined : k.kept;
}

/**
 * Pop-up mode, for the reply sender (#374, live 2026-12-08 22:13Z): closes the chat box named buyer · title with its own
 * Close button, the read's step after each chat. A box left open on the inbox tab shows the buyer's next message as read,
 * so no unread count comes and the inbox watch asks for no read. True when the button was clicked; false when it is not
 * there exactly once, or in page mode. One click, never retried; nothing else is touched.
 */
export async function closeChatBox(page: Page, row: { buyer: string; title: string }, timing: InboxReadTiming, totalMs: number): Promise<boolean> {
  if (INBOX_VIA !== 'popup' || page.isClosed()) return false;
  try {
    return await clickControl(page, 'closechat', timing, new Clock(totalMs), row);
  } catch {
    return false;
  }
}

/** Whole dollars with thousands commas, optional cents: "$70,312", "$1,250.50". Anything else is no price. */
const PRICE_RE = /^\$(\d{1,3}(?:,\d{3})*)(?:\.(\d\d))?$/;
/** The contract's bounds for listing_price_cents (InboxThreadSchema) and listing_title. */
const MAX_PRICE_CENTS = 1_000_000_000;
const MAX_LISTING_TITLE = 200;

/** The listing price in cents when the box showed exactly one well-formed price within the contract's bounds; else null. */
function priceCents(prices: string[]): number | null {
  if (prices.length !== 1) return null;
  const m = PRICE_RE.exec(prices[0]!);
  if (!m) return null;
  const cents = Number(m[1]!.replace(/,/g, '')) * 100 + Number(m[2] ?? '0');
  return Number.isSafeInteger(cents) && cents >= 1 && cents <= MAX_PRICE_CENTS ? cents : null;
}

/**
 * The threads as readInbox reports them (task ai-8): each with the listing title its row and header showed and, when
 * the thread showed one, the listing price. Both fields are optional in the contract, so a cloud that does not know
 * them drops them; readFacebookInbox's own threads stay without them.
 */
export function threadsWithListingFacts(r: InboxReadResult): InboxThread[] {
  return r.threads.map((t) => {
    const title = r.listing_titles[t.external_thread_id];
    const cents = r.listing_prices?.[t.external_thread_id];
    return {
      ...t,
      ...(title !== undefined && title.length <= MAX_LISTING_TITLE ? { listing_title: title } : {}),
      ...(cents !== undefined ? { listing_price_cents: cents } : {}),
    };
  });
}

/** The MarketplaceAdapter readInbox shape, for fbw-1 to wire: the threads, with their listing facts, read on ctx.page. */
export async function readInbox(ctx: AdapterContext): Promise<InboxThread[]> {
  return threadsWithListingFacts(await readFacebookInbox(ctx.page));
}
