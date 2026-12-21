import { setTimeout as sleep } from 'node:timers/promises';
import type { ElementHandle, Page } from 'playwright';
import { FACEBOOK_BASE_URL } from '../../shared/protocol.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError } from '../extension/bridge.js';
import { DEFAULT_INBOX_READ_TIMING, INBOX_VIA, FacebookAccountRestrictedError, InboxUnavailableError, closeChatBox, dockThreadKey, inboxRowsFor, openInboxRow } from './facebook_inbox_read.js';
import { EARLIER_SETTLE_MS, MAX_EARLIER_LOADS, bottomOf, moveLogToBottom, moveLogToTop, replyThreadMessages, scrollAtBottom, type BuildContext, type ReplyThreadMessage } from './facebook_inbox_read.js';
import { HIDDEN_CHATS_SRC, LOG_SCROLL_SRC, START_SHOWN_SRC } from './facebook_inbox_read.js';
import { fingerprint, type ChatMemory } from './facebook_chat_memory.js';
import { PreconditionError, SessionLostError, type AdapterContext, type MarketplaceAdapter } from './types.js';

/**
 * The D37 Facebook reply sender (task inb-2): sends one reply in one Marketplace thread through the worker-controlled,
 * signed-in browser session, and reads it back. Isolated: nothing imports it yet (fbw-1 wires it into the Store-UI
 * adapter's sendReply and findReply).
 *
 * It reads a thread exactly as the inbox reader does (facebook_inbox_read.ts, inb-1): the same header and message-log
 * labels, the same bubble grammar, the same listing link, the same message ids (a parity test holds them equal). The
 * in-page snapshot is a copy of the reader's, plus the composer; the reader does not export its own.
 *
 * What it does to the page: page.goto to the thread's own address, focus() on the thread's composer (no click), one
 * keyboard.insertText of the whole reply (ordinary Playwright input: no typing key by key, no pauses, no humanization),
 * and one Enter. Nothing else. Before the text goes in and again before the Enter, the thread is checked again: the
 * address names the same thread, the header and the message log name the same buyer · listing, the one composer on the
 * page is labelled for that thread and sits in that thread's box, it has the focus, and it holds nothing (before input)
 * or exactly our text (before the Enter). Any doubt before the Enter is ActionDefiniteFailureError: nothing was sent.
 * Text already entered stays as a draft in the composer (it is never cleared by a key press of ours); the next try then
 * refuses on the non-empty composer until a person clears it. That is on purpose: fail closed.
 *
 * After the Enter the outcome is only ever "sent" or UNKNOWN. Sent needs a read-back: two snapshots alike in which the
 * same thread shows one more message of ours with exactly this text than before, that message is our newest one, and
 * the composer no longer holds the text. Anything else (the page closed, a browser restart, a login page, the text not
 * shown, shown twice, another newest message) is UNKNOWN with the state observed, and there is never a second Enter.
 * An UNKNOWN is settled only by a later read: findFacebookReply (VERIFY_OPERATION).
 *
 * Every selector, path and phrase here is UNVERIFIED against live Facebook: the composer label "Write to <buyer> ·
 * <title>" and Enter-to-send match the one recorded dock (test/fixtures/facebook-fake/thread.html); the direct thread
 * address /messages/t/<id>/, the bubble shown for our own fresh message, and whether insertText reaches a live (Lexical)
 * composer are assumptions until a supervised live run. No module-level state: each call works only on the page it is
 * given (the account's own context). Errors carry fixed codes only, never page text, names or the reply.
 */

export interface ReplyTiming {
  /** The longest the thread is waited for to render and hold still, before the send. */
  capMs: number;
  pollMs: number;
  /** Everything before the Enter. Past it the send is refused (nothing was sent). */
  totalMs: number;
  navTimeoutMs: number;
  /** One page action (focus, insertText, the Enter). */
  actionTimeoutMs: number;
  /** The read-back after the Enter, on its own clock. Past it the outcome is UNKNOWN. */
  readBackMs: number;
}

export const DEFAULT_REPLY_TIMING: ReplyTiming = {
  capMs: 15_000,
  pollMs: 500,
  totalMs: 90_000,
  navTimeoutMs: 30_000,
  actionTimeoutMs: 5_000,
  readBackMs: 20_000,
};

/** The thread's header must name exactly this buyer and this listing title (fbw-1 passes the lead's). */
export interface ReplyExpect {
  buyer: string;
  title: string;
}

export interface ReplyOptions {
  expect?: ReplyExpect;
  timing?: ReplyTiming;
  /** Counts only, for the log: why the composer was refused. */
  onNote?: (note: { code: string; composers: number; editables: number }) => void;
  /** Pop-up mode: whether the chat box this call opened was closed again afterwards (#374). */
  onClosed?: (closed: boolean) => void;
  /**
   * #374: what the box remembers of this account's chats (the reader's memory, which the reader writes). With it a long
   * chat whose box shows only its newest messages is judged, sent in and read back at its bottom.
   */
  memory?: ChatMemory;
}

export type SendReplyOutcome = { outcome: 'sent'; external_message_id: string } | { outcome: 'unknown'; observed: string };
export type FindReplyOutcome = { state: 'present'; external_message_id: string } | { state: 'absent' } | { state: 'unknown'; observed: string };

/** The thread id the inbox reader hands out: fb:<listing id>:<thread address id>. */
const THREAD_ID_RE = /^fb:(\d{5,30}):(\d{5,30}|b[0-9a-f]{32})$/;
/** A chat-box thread (seen live 2026-12-04): named by its listing and its buyer, opened only from its inbox row. */
const DOCK_KEY_RE = /^b[0-9a-f]{32}$/;
const INBOX_PATH_RE = /^\/marketplace\/inbox\/?$/;
/** How many inbox rows of the same buyer are opened to find the thread's listing. */
const MAX_DOCK_CANDIDATES = 5;
const THREAD_PATH_RE = /^\/messages\/t\/(\d{5,30})\/?$/;
const LISTING_ID_RE = /^\d{5,30}$/;
const FB_MESSAGE_ID_RE = /^[0-9A-Za-z._:$-]{1,150}$/;
const SELF_NAME = 'You';
const STARTED_SUFFIX = ' started this chat.';
const SEP = ' · ';
const MAX_BODY = 10_000;
const MAX_MESSAGES = 500;
/**
 * One line of plain text: no line breaks, tabs or other control or format characters, no space other than a single
 * plain space, nothing at either end. Multi-line replies are not supported yet (Enter sends; how a live composer takes a
 * line break is UNVERIFIED), and the read-back compares the text exactly, so text Facebook might reshape is refused.
 */
const BAD_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|[^\S ]| {2}/;

/** The same list as facebook_inbox_read.ts, lower-cased. */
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

/**
 * One snapshot of the open thread. `arg.mode` is 'thread' (the facts below) or 'composer' (the thread's one composer
 * element, or null). The block, restriction and thread parts are the inbox reader's, unchanged; the thread is named by
 * its single header instead of an inbox row. Plain JavaScript, evaluated as an expression.
 */
const SNAPSHOT_SRC = String.raw`(function (arg) {
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(); };
  var ROW = 'div[role="button"]';
  var HEAD = '[aria-label^="Conversation titled "]', LOG = '[aria-label^="Messages in conversation titled "]';
  var BUBBLE = '[role="button"][aria-label^="Enter, Message sent "]';
  var COMPOSER = '[contenteditable="true"][role="textbox"][aria-label^="Write to "]';
  var HP = 'Conversation titled ', LP = 'Messages in conversation titled ', CP = 'Write to ';
  var path = location.pathname;
  var block = null;
  if (/^\/(checkpoint|two_step_verification|two_factor|auth_platform)(\/|$)/.test(path)) block = 'challenged';
  else if (path.indexOf('/login') === 0 || path === '/marketplace/') block = 'logged_out';
  else if (document.querySelector('input[type="password"]')) block = 'logged_out';
  var main = document.querySelector('[role="main"]');
  var root = main || document.body;
  var restricted = false;
  var scan = function (el) {
    var copy = el.cloneNode(true);
    var cut = copy.querySelectorAll(ROW + ',' + HEAD + ',' + LOG + ',' + BUBBLE + ',[contenteditable],a[href*="/messages/t/"],[role="navigation"],[role="row"],[role="gridcell"],[role="listitem"],[role="option"]');
    for (var c = 0; c < cut.length; c++) if (cut[c].parentNode) cut[c].parentNode.removeChild(cut[c]);
    var text = clean(copy.textContent).toLowerCase().replace(/[\u2018\u2019]/g, "'");
    for (var p = 0; p < arg.phrases.length; p++) if (text.indexOf(arg.phrases[p]) >= 0) restricted = true;
  };
  if (root) scan(root);
  ${HIDDEN_CHATS_SRC}
  ${START_SHOWN_SRC}
  ${LOG_SCROLL_SRC}
  var dialogs = Array.prototype.filter.call(document.querySelectorAll('[role="dialog"],[role="alertdialog"]'), function (x) { return !hiddenChats(x); });
  for (var d = 0; d < dialogs.length; d++) if (main && !main.contains(dialogs[d])) scan(dialogs[d]);
  // A chat-box thread (arg.want, its "buyer · title"): other chat boxes may be open beside it, so only the header, the
  // message log and the composer that name exactly this thread count; each must still be there exactly once.
  var only = function (list, text) {
    if (!arg.want) return list;
    var out = [];
    for (var i = 0; i < list.length; i++) if (clean(list[i].getAttribute('aria-label')) === text) out.push(list[i]);
    return out;
  };
  var hs = only(document.querySelectorAll(HEAD), HP + arg.want), lg = only(document.querySelectorAll(LOG), LP + arg.want), cs = only(document.querySelectorAll(COMPOSER), CP + arg.want);
  var base = { path: path, block: block, restricted: restricted, dialog: dialogs.length > 0, heads: hs.length, logs: lg.length,
    composers: cs.length, label: null, logMatch: 0, boxed: false, itemIds: [], bubbles: [], unreadable: 0,
    composerOk: false, focused: false, composerText: '', editables: 0 };
  var none = arg.mode === 'composer' ? null : base;
  if (block !== null || restricted || hs.length !== 1 || lg.length !== 1) return none;
  var label = clean(hs[0].getAttribute('aria-label')).slice(HP.length);
  base.label = label;
  if (clean(lg[0].getAttribute('aria-label')) !== LP + label) return none;
  base.logMatch = 1;
  var log = lg[0];
  var box = hs[0];
  while (box && !box.contains(log)) box = box.parentElement;
  if (!box || box.querySelectorAll(HEAD).length !== 1 || box.querySelectorAll(LOG).length !== 1) return none;
  base.boxed = true;
  base.startShown = startShown(log, box);
  base.scroll = logScroll(log);
  base.editables = box.querySelectorAll('[contenteditable="true"]').length;
  var comp = cs.length === 1 && clean(cs[0].getAttribute('aria-label')) === CP + label && box.contains(cs[0]) && !log.contains(cs[0]) ? cs[0] : null;
  if (arg.mode === 'composer') return comp;
  if (comp) {
    base.composerOk = true;
    var ae = document.activeElement;
    base.focused = !!ae && (ae === comp || comp.contains(ae));
    base.composerText = clean(comp.textContent);
  }
  var links = box.querySelectorAll('a[href*="/marketplace/item/"]');
  for (var a = 0; a < links.length; a++) {
    if (log.contains(links[a]) || links[a].closest(BUBBLE)) continue;
    var im = /\/marketplace\/item\/(\d{5,30})(\/|$|\?)/.exec(links[a].getAttribute('href') || '');
    if (im && base.itemIds.indexOf(im[1]) < 0) base.itemIds.push(im[1]);
  }
  var BUBBLE_RE = /^Enter, Message sent (.+?) by ([^:]+?)(?:: ([\s\S]*))?$/;
  var bs = log.querySelectorAll(BUBBLE);
  for (var b = 0; b < bs.length; b++) {
    var el = bs[b];
    var outerB = el.parentElement ? el.parentElement.closest(BUBBLE) : null;
    if (outerB && log.contains(outerB)) continue;
    var bm = BUBBLE_RE.exec((el.getAttribute('aria-label') || '').replace(/\u00a0/g, ' '));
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

interface Bubble {
  who: string;
  when: string;
  text: string;
  fbId: string | null;
}

interface Snap {
  path: string;
  block: 'logged_out' | 'challenged' | null;
  restricted: boolean;
  dialog: boolean;
  heads: number;
  logs: number;
  composers: number;
  label: string | null;
  logMatch: number;
  boxed: boolean;
  /** Facebook's conversation header is drawn above the first message (START_SHOWN_SRC, #374). */
  startShown: boolean;
  /** #374: the log stands at its bottom or is wholly in view (LOG_SCROLL_SRC): the newest message is in view. */
  atBottom: boolean;
  itemIds: string[];
  bubbles: Bubble[];
  unreadable: number;
  composerOk: boolean;
  focused: boolean;
  composerText: string;
  /** How many editable fields the thread's own box holds (for the composer_missing note). */
  editables: number;
}

/** A thread message as the sender compares it: id, direction and fingerprint (never compared by its shown text). */
type Msg = ReplyThreadMessage;

/**
 * #374: what a judgement of a thread may use besides the snapshot itself: the box's memory, and the newest messages
 * of the latest snapshot at the log's bottom (to join to the start when the log was moved up).
 */
interface Reading {
  memory?: ChatMemory;
  bottom?: BuildContext['bottom'];
}

interface Want {
  threadId: string;
  itemId: string;
  urlId: string;
  /** A chat-box thread: opened from its inbox row, the address stays the inbox's. */
  dock: boolean;
  /** The chat-box thread's "buyer · title", set once its row is known (openAndSettle). */
  dockLabel?: string;
  /** The row the chat box was opened from (openAndSettle), so the box can be closed again (closeBox). */
  dockRow?: { buyer: string; title: string };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

/** The page's answer, shape-checked: anything unexpected counts as a failed snapshot, never as data. */
function parseSnap(v: unknown): Snap | null {
  if (!isObj(v) || !isStr(v['path']) || !isBool(v['restricted']) || !isBool(v['dialog']) || !isBool(v['boxed'])) return null;
  if (!isBool(v['composerOk']) || !isBool(v['focused']) || !isStr(v['composerText'])) return null;
  const { block, heads, logs, composers, label, logMatch, itemIds, bubbles, unreadable } = v;
  if (block !== null && block !== 'logged_out' && block !== 'challenged') return null;
  if (!isCount(heads) || !isCount(logs) || !isCount(composers) || !isCount(logMatch) || !isCount(unreadable)) return null;
  if (!(label === null || isStr(label))) return null;
  if (!Array.isArray(itemIds) || !itemIds.every((id) => isStr(id) && LISTING_ID_RE.test(id)) || !Array.isArray(bubbles)) return null;
  const out: Bubble[] = [];
  for (const x of bubbles as unknown[]) {
    if (!isObj(x) || !isStr(x['who']) || !isStr(x['when']) || !isStr(x['text']) || !(x['fbId'] === null || isStr(x['fbId']))) return null;
    out.push({ who: x['who'], when: x['when'], text: x['text'], fbId: x['fbId'] });
  }
  return {
    path: v['path'],
    block,
    restricted: v['restricted'],
    dialog: v['dialog'],
    heads,
    logs,
    composers,
    label,
    logMatch,
    boxed: v['boxed'],
    startShown: v['startShown'] === true,
    atBottom: scrollAtBottom(v['scroll']),
    itemIds: itemIds as string[],
    bubbles: out,
    unreadable,
    composerOk: v['composerOk'],
    focused: v['focused'],
    composerText: v['composerText'],
    editables: isCount(v['editables']) ? v['editables'] : 0,
  };
}

const snapshotExpr = (mode: 'thread' | 'composer', want?: string) => `(${SNAPSHOT_SRC})(${JSON.stringify({ mode, phrases: RESTRICTION_PHRASES, want: want ?? null })})`;

/** The time is up: before the Enter a refusal, after it UNKNOWN, while finding UNKNOWN. */
class TimeUp extends Error {
  constructor() {
    super('FACEBOOK_REPLY_TIME_UP');
  }
}

class Clock {
  private readonly end: number;
  constructor(totalMs: number) {
    this.end = Date.now() + totalMs;
  }
  remaining(): number {
    return Math.max(0, this.end - Date.now());
  }
  left(): number {
    const ms = this.remaining();
    if (ms <= 0) throw new TimeUp();
    return ms;
  }
}

/**
 * One page call raced against the clock (the reader's bounded(), with TimeUp): never started when the time is spent,
 * never retried, and a late answer or failure is swallowed (`late` releases a late handle).
 */
async function bounded<T>(start: (ms: number) => Promise<T>, clock: Clock, late?: (v: T) => unknown): Promise<T> {
  const ms = clock.left();
  const work = (async () => start(ms))();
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
      reject(new TimeUp());
    }, clock.remaining());
  });
  try {
    return await Promise.race([work, stop]);
  } finally {
    clearTimeout(timer);
  }
}

async function snapshot(page: Page, clock: Clock, want?: Want): Promise<Snap | null> {
  try {
    return parseSnap(await bounded(() => page.evaluate(snapshotExpr('thread', want?.dockLabel)), clock));
  } catch (err) {
    if (err instanceof TimeUp) throw err;
    return null; // a navigation in progress destroys the context: the next poll reads again
  }
}

/** A login or challenge page is a session stop (M10 pauses the account), a restriction page a precondition stop. */
function stopIfBlocked(s: Snap): void {
  if (s.block === 'logged_out') throw new SessionLostError('LOGGED_OUT');
  if (s.block === 'challenged') throw new SessionLostError('CHALLENGED');
  if (s.restricted) throw new FacebookAccountRestrictedError();
}

/** The page's address is the wanted thread's: its own address, or (a chat-box thread) the inbox. */
// Pop-up mode (INBOX_VIA): a chat box opens on whatever Facebook page the tab is on, the Marketplace inbox page included
// (the parked inbox tab, D87, #356); judge() names the box by its header, log and listing, not by the address.
const onThread = (path: string, want: Want): boolean => (want.dock ? INBOX_VIA === 'popup' || INBOX_PATH_RE.test(path) : THREAD_PATH_RE.exec(path)?.[1] === want.urlId);

const refuse = (code: string) => new ActionDefiniteFailureError(`REPLY_${code.toUpperCase()}`);

function parseThreadId(threadId: string): Want | null {
  const m = THREAD_ID_RE.exec(threadId);
  return m ? { threadId, itemId: m[1]!, urlId: m[2]!, dock: DOCK_KEY_RE.test(m[2]!) } : null;
}

const validText = (text: string) => text.length > 0 && text.length <= MAX_BODY && text === text.trim() && !BAD_TEXT_RE.test(text);

type Judged = { ok: true; label: string; messages: Msg[] } | { ok: false; code: string };

/**
 * Is this snapshot exactly the wanted thread, and what are its messages? The address names the thread, one header and
 * one message log name the same buyer · title inside one box, the box's one listing link is the thread id's listing,
 * and the messages build with the reader's rules (the reader's buildThread, ids included).
 */
function judge(s: Snap, want: Want, expect: ReplyExpect | undefined, reading: Reading): Judged {
  if (!onThread(s.path, want)) return { ok: false, code: 'thread_not_opened' };
  if (s.dialog) return { ok: false, code: 'dialog_open' };
  if (s.heads > 1 || s.logs > 1 || s.composers > 1) return { ok: false, code: 'ambiguous_thread' };
  if (s.heads === 0 || s.logs === 0 || s.label === null) return { ok: false, code: 'thread_not_rendered' };
  if (s.logMatch !== 1) return { ok: false, code: 'identity_mismatch' };
  if (!s.boxed) return { ok: false, code: 'ambiguous_thread' };
  const at = s.label.indexOf(SEP);
  const buyer = at >= 0 ? s.label.slice(0, at).trim() : '';
  const title = at >= 0 ? s.label.slice(at + SEP.length).trim() : '';
  if (buyer === '' || title === '' || buyer === SELF_NAME) return { ok: false, code: 'identity_mismatch' };
  if (expect && (buyer !== expect.buyer || title !== expect.title)) return { ok: false, code: 'identity_mismatch' };
  // A chat-box thread is named by its buyer: the header's buyer must be the thread id's.
  if (want.dock && dockThreadKey(buyer) !== want.urlId) return { ok: false, code: 'identity_mismatch' };
  if (s.unreadable > 0) return { ok: false, code: 'message_unreadable' };
  if (s.itemIds.length === 0) return { ok: false, code: 'no_listing' };
  if (s.itemIds.length > 1) return { ok: false, code: 'ambiguous_listing' };
  if (s.itemIds[0] !== want.itemId) return { ok: false, code: 'listing_mismatch' };
  const built = replyThreadMessages(want.itemId, want.urlId, buyer, s, { ...(reading.memory ? { memory: reading.memory } : {}), ...(reading.bottom ? { bottom: reading.bottom } : {}) });
  return 'code' in built ? { ok: false, code: built.code } : { ok: true, label: s.label, messages: built.messages };
}

/** After a judgement: a snapshot at the log's bottom keeps its newest messages for a later join (#374). */
function noteBottom(s: Snap, reading: Reading): void {
  if (s.label === null || !s.atBottom) return;
  const at = s.label.indexOf(SEP);
  if (at < 0) return;
  const b = bottomOf(s.label.slice(0, at).trim(), s);
  if (b) reading.bottom = b;
}

/**
 * #374: a long chat the box cannot judge from the view it has. Moved to its bottom first (the newest messages, which the
 * box's memory places); only a log already at its bottom, with no memory to place it, is moved to its top, where a box
 * that loads the rest shows the whole chat. Once moved up it is not moved down again (no back and forth). A scroll only.
 */
async function moveForHistory(page: Page, s: Snap, code: string, moves: { loads: number; nextLoad: number; up: boolean }, ms: number): Promise<void> {
  if ((code !== 'history_incomplete' && code !== 'history_unplaced') || s.label === null || moves.loads >= MAX_EARLIER_LOADS || Date.now() < moves.nextLoad) return;
  const at = s.label.indexOf(SEP);
  const buyer = s.label.slice(0, at);
  const title = s.label.slice(at + SEP.length);
  let moved = false;
  if (!s.atBottom && !moves.up) moved = await moveLogToBottom(page, buyer, title, ms);
  else if (s.atBottom && code === 'history_incomplete') moved = moves.up = await moveLogToTop(page, buyer, title, ms);
  if (moved) moves.loads++;
  moves.nextLoad = Date.now() + EARLIER_SETTLE_MS;
}

async function openThread(page: Page, want: Want, timing: ReplyTiming, clock: Clock): Promise<boolean> {
  try {
    // The thread's own address (UNVERIFIED that a direct visit opens the same thread view the inbox does).
    await bounded((ms) => page.goto(`${FACEBOOK_BASE_URL}/messages/t/${want.urlId}/`, { waitUntil: 'domcontentloaded', timeout: Math.min(timing.navTimeoutMs, ms) }), clock);
    return true;
  } catch (err) {
    if (err instanceof TimeUp) throw err;
    return false;
  }
}

type Settled = { ok: true; snap: Snap; label: string; messages: Msg[]; bottom?: BuildContext['bottom'] } | { ok: false; code: string };

/** The thread once two snapshots agree (address, header, listing, messages, composer text), or the last reason not. */
async function settle(page: Page, want: Want, expect: ReplyExpect | undefined, timing: ReplyTiming, clock: Clock, reading: Reading): Promise<Settled> {
  const deadline = Date.now() + Math.min(timing.capMs, clock.left());
  let last: string | null = null;
  let code = 'thread_not_opened';
  const moves = { loads: 0, nextLoad: 0, up: false };
  for (;;) {
    if (page.isClosed()) return { ok: false, code: 'page_closed' };
    const s = await snapshot(page, clock, want);
    if (!s) {
      code = 'page_error';
      last = null;
    } else {
      stopIfBlocked(s);
      const j = judge(s, want, expect, reading);
      noteBottom(s, reading);
      if (!j.ok) {
        code = j.code;
        last = null;
        // A long conversation shows only part of itself (#374, live 2026-12-07 18:59Z and 2026-12-08): the reader's own
        // steps (moveForHistory), at most MAX_EARLIER_LOADS times and once per EARLIER_SETTLE_MS. No input event.
        await moveForHistory(page, s, j.code, moves, clock.left());
      } else {
        const key = JSON.stringify([s.path, s.label, s.itemIds, s.bubbles, s.composerText]);
        if (key === last) return { ok: true, snap: s, label: j.label, messages: j.messages, ...(reading.bottom ? { bottom: reading.bottom } : {}) };
        last = key;
        code = 'thread_not_rendered';
      }
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  clock.left();
  return { ok: false, code };
}

/**
 * The wanted thread, open and settled. A thread with its own address is visited there. A chat-box thread is opened from
 * its inbox row: the rows whose buyer is the thread id's (at most MAX_DOCK_CANDIDATES; one buyer may ask about several
 * listings) are opened one after the other with the reader's own click, until the box that opens shows the thread
 * id's listing. Opening a row is what reading the inbox already does; nothing is typed here.
 */
async function openAndSettle(page: Page, want: Want, expect: ReplyExpect | undefined, timing: ReplyTiming, clock: Clock, memory: ChatMemory | undefined): Promise<Settled> {
  if (!want.dock) {
    if (!(await openThread(page, want, timing, clock))) return { ok: false, code: 'navigation_failed' };
    return settle(page, want, expect, timing, clock, memory ? { memory } : {});
  }
  const inbox = { ...DEFAULT_INBOX_READ_TIMING, capMs: timing.capMs, pollMs: timing.pollMs, navTimeoutMs: timing.navTimeoutMs, clickTimeoutMs: timing.actionTimeoutMs };
  try {
    const rows = (await inboxRowsFor(page, inbox, clock.left())).filter((r) => dockThreadKey(r.buyer) === want.urlId && (!expect || (r.buyer === expect.buyer && r.title === expect.title)));
    if (rows.length === 0) return { ok: false, code: 'row_not_found' };
    if (rows.length > MAX_DOCK_CANDIDATES) return { ok: false, code: 'row_ambiguous' };
    let last: Settled = { ok: false, code: 'row_not_found' };
    for (const row of rows) {
      if (!(await openInboxRow(page, row, inbox, clock.left()))) {
        last = { ok: false, code: 'row_moved' };
        continue;
      }
      want.dockLabel = `${row.buyer}${SEP}${row.title}`;
      want.dockRow = { buyer: row.buyer, title: row.title };
      last = await settle(page, want, { buyer: row.buyer, title: row.title }, timing, clock, memory ? { memory } : {});
      // Another listing of the same buyer: the next row. Any other answer is this thread's.
      if (last.ok || last.code !== 'listing_mismatch') return last;
    }
    delete want.dockLabel;
    return last;
  } catch (err) {
    if (err instanceof InboxUnavailableError) return { ok: false, code: `inbox_${err.reason}` };
    throw err;
  }
}

/**
 * After a send or a check in pop-up mode (#374, live 2026-12-08 22:13Z): the chat box this call opened is closed with
 * its own Close button, as the read closes each chat it opened. Left open on the inbox tab, the box shows the buyer's
 * next message as read and no unread count comes, so that message waited for the next scheduled read.
 */
async function closeBox(page: Page, want: Want, timing: ReplyTiming, opts: ReplyOptions): Promise<void> {
  if (!want.dockRow || INBOX_VIA !== 'popup' || page.isClosed()) return;
  const inbox = { ...DEFAULT_INBOX_READ_TIMING, capMs: timing.capMs, pollMs: timing.pollMs, navTimeoutMs: timing.navTimeoutMs, clickTimeoutMs: timing.actionTimeoutMs };
  const closed = await closeChatBox(page, want.dockRow, inbox, timing.actionTimeoutMs + 1_000);
  opts.onClosed?.(closed);
}

/** Our messages of exactly this text, by fingerprint (#374: the messages before the box's view are known only so). */
const outWith = (messages: Msg[], threadId: string, text: string) => {
  const fp = fingerprint(threadId, 'OUT', text);
  return messages.filter((m) => m.direction === 'OUT' && m.fp === fp);
};

/** Our identical reply after the buyer's newest message. */
function alreadyAnswered(messages: Msg[], threadId: string, text: string): boolean {
  let lastIn = -1;
  messages.forEach((m, i) => {
    if (m.direction === 'IN') lastIn = i;
  });
  return outWith(messages.slice(lastIn + 1), threadId, text).length > 0;
}

function composerCode(s: Snap, wantText: string): string | null {
  if (s.composers === 0) return 'composer_missing';
  if (!s.composerOk) return 'composer_mismatch';
  if (s.composerText !== wantText) return wantText === '' ? 'composer_not_empty' : 'composer_text_differs';
  return null;
}

/**
 * The check right after focus (wantText '') and right before the Enter (wantText = the reply): one snapshot, refused at
 * the first doubt. Same address, same header label, still the wanted thread, the composer is this thread's, focused, and
 * holds exactly wantText. Returns the thread's messages at that moment.
 */
async function recheck(page: Page, want: Want, label: string, expect: ReplyExpect | undefined, wantText: string, clock: Clock, reading: Reading): Promise<Msg[]> {
  const look = async (): Promise<{ s: Snap; j: Judged }> => {
    const s = await snapshot(page, clock, want);
    if (!s) throw refuse(page.isClosed() ? 'page_closed' : 'page_error');
    stopIfBlocked(s);
    if (!onThread(s.path, want) || s.label !== label) throw refuse('thread_changed');
    return { s, j: judge(s, want, expect, reading) };
  };
  let { s, j } = await look();
  // Review of 6bd73d5 (#374): a reply of two or three lines grows the composer, and a long chat's log that does not stay
  // pinned is then no longer at its bottom, where such a chat is judged. Moved back to its bottom once (a scroll only;
  // the composer keeps its text and focus) and judged again, never refused with the typed text left behind.
  if (!j.ok && (j.code === 'history_incomplete' || j.code === 'history_unplaced') && !s.atBottom && !s.startShown) {
    const at = label.indexOf(SEP);
    if (await moveLogToBottom(page, label.slice(0, at), label.slice(at + SEP.length), clock.left())) {
      await sleep(Math.min(EARLIER_SETTLE_MS, Math.max(0, clock.left() - 2_000)));
      ({ s, j } = await look());
    }
  }
  if (!j.ok) throw refuse(j.code);
  if (s.composers === 0 || !s.composerOk) throw refuse('composer_mismatch');
  if (!s.focused) throw refuse('composer_not_focused');
  const c = composerCode(s, wantText);
  if (c) throw refuse(c);
  return j.messages;
}

/** Lets go of a page handle without waiting on the page. */
function release(h: { dispose(): Promise<void> }): void {
  h.dispose().catch(() => undefined);
}

/**
 * After the one Enter: sent only on a read-back (two snapshots alike, one more message of ours with exactly this text
 * than `before`, our newest message, the composer no longer holding it); otherwise UNKNOWN with the last state seen.
 * Never throws, never sends again.
 */
async function readBack(page: Page, want: Want, label: string, before: number, text: string, timing: ReplyTiming, memory: ChatMemory | undefined): Promise<SendReplyOutcome> {
  const clock = new Clock(timing.readBackMs);
  let observed = 'reply_not_seen';
  let lastOk: string | null = null;
  const moves = { loads: 0, nextLoad: 0, up: false };
  // A new reading: the newest messages from before the send must never be joined to what is read after it.
  const reading: Reading = memory ? { memory } : {};
  const mine = fingerprint(want.threadId, 'OUT', text);
  for (;;) {
    if (page.isClosed()) return { outcome: 'unknown', observed: 'page_closed' };
    let s: Snap | null;
    try {
      s = await snapshot(page, clock, want);
    } catch {
      break; // the read-back time is up
    }
    let okId: string | null = null;
    if (!s) observed = page.isClosed() ? 'page_closed' : 'page_error';
    else if (s.block !== null) return { outcome: 'unknown', observed: s.block };
    else if (s.restricted) return { outcome: 'unknown', observed: 'restricted' };
    else if (!onThread(s.path, want) || s.label !== label) observed = 'thread_changed';
    else {
      const j = judge(s, want, undefined, reading);
      noteBottom(s, reading);
      if (!j.ok) {
        observed = j.code;
        // Live 2026-12-07 19:45Z and 2026-12-08 (#374): after the send a long conversation's box showed only part of
        // itself and this read-back ended UNKNOWN. The same steps as settle() (moveForHistory). A scroll only.
        await moveForHistory(page, s, j.code, moves, clock.remaining());
      } else {
        const count = outWith(j.messages, want.threadId, text).length;
        const newestOut = j.messages.filter((m) => m.direction === 'OUT').at(-1);
        if (count <= before) observed = 'reply_not_seen';
        else if (count > before + 1) observed = 'reply_seen_twice';
        else if (!newestOut || newestOut.fp !== mine) observed = 'newest_out_differs';
        else if (s.composerText === text) observed = 'composer_still_holds_text';
        else {
          observed = 'not_settled';
          okId = newestOut.external_message_id;
          const key = JSON.stringify([s.path, s.label, s.itemIds, s.bubbles, s.composerText]);
          if (key === lastOk) return { outcome: 'sent', external_message_id: okId };
          lastOk = key;
        }
      }
    }
    if (okId === null) lastOk = null;
    if (clock.remaining() < timing.pollMs) break;
    await sleep(timing.pollMs);
  }
  return { outcome: 'unknown', observed: page.isClosed() ? 'page_closed' : observed };
}

/**
 * Sends `text` as one reply in the thread `threadId` (fb:<listing id>:<thread address id>, from the inbox reader) on
 * `page`, the account's own signed-in page. Before the Enter: SessionLostError (LOGGED_OUT, CHALLENGED) or
 * FacebookAccountRestrictedError on such a page, ActionDefiniteFailureError (REPLY_<code>) for any other doubt; nothing
 * was sent in either case. After the Enter: { outcome: 'sent' } only with a read-back, else { outcome: 'unknown' }.
 * An identical reply of ours after the buyer's newest message is refused (REPLY_ALREADY_PRESENT), so a repeated call
 * never sends the same reply twice; the executor's own findReply precheck stays the first guard.
 */
export async function sendFacebookReply(page: Page, threadId: string, text: string, opts: ReplyOptions = {}): Promise<SendReplyOutcome> {
  const want = parseThreadId(threadId);
  if (!want) throw refuse('thread_id_invalid');
  if (!validText(text)) throw refuse('text_invalid');
  try {
    return await sendIn(page, want, text, opts);
  } finally {
    await closeBox(page, want, opts.timing ?? DEFAULT_REPLY_TIMING, opts);
  }
}

async function sendIn(page: Page, want: Want, text: string, opts: ReplyOptions): Promise<SendReplyOutcome> {
  const timing = opts.timing ?? DEFAULT_REPLY_TIMING;
  const clock = new Clock(timing.totalMs);
  let label: string;
  let before: number;
  try {
    const first = await openAndSettle(page, want, opts.expect, timing, clock, opts.memory);
    if (!first.ok) throw refuse(first.code);
    // The rechecks judge the same way the settled read did: with the memory, and the newest messages it saw at the bottom.
    const reading: Reading = { ...(opts.memory ? { memory: opts.memory } : {}), ...(first.bottom ? { bottom: first.bottom } : {}) };
    label = first.label;
    const c = composerCode(first.snap, '');
    if (c) {
      opts.onNote?.({ code: c, composers: first.snap.composers, editables: first.snap.editables });
      throw refuse(c);
    }
    if (alreadyAnswered(first.messages, want.threadId, text)) throw refuse('already_present');
    const handle = await bounded(() => page.evaluateHandle(snapshotExpr('composer', want.dockLabel)), clock, (late) => late.dispose()).catch((err: unknown) => {
      if (err instanceof TimeUp) throw err;
      return null;
    });
    const composer = (handle?.asElement() ?? null) as ElementHandle<Node> | null;
    if (!composer) {
      if (handle) release(handle);
      throw refuse('composer_mismatch');
    }
    try {
      // Focus only, no click: a click could land on whatever sits over the composer.
      await bounded(() => composer.focus(), clock);
    } catch (err) {
      if (err instanceof TimeUp) throw err;
      throw refuse('composer_not_focused');
    } finally {
      release(composer);
    }
    await recheck(page, want, label, opts.expect, '', clock, reading);
    try {
      await bounded(() => page.keyboard.insertText(text), clock);
    } catch (err) {
      if (err instanceof TimeUp) throw err;
      throw refuse('input_failed');
    }
    before = outWith(await recheck(page, want, label, opts.expect, text, clock, reading), want.threadId, text).length;
  } catch (err) {
    if (err instanceof TimeUp) throw refuse('time_exhausted');
    throw err;
  }
  // The one send. From here on the outcome is sent or UNKNOWN, never a refusal and never a second press.
  try {
    await bounded(() => page.keyboard.press('Enter'), new Clock(timing.actionTimeoutMs));
  } catch {
    return { outcome: 'unknown', observed: page.isClosed() ? 'page_closed' : 'press_failed' };
  }
  return readBack(page, want, label, before, text, timing, opts.memory);
}

/**
 * Is our reply `text` in the thread after the message `afterMessageId` (from the start when null)? present with its id,
 * absent, or unknown with the reason the thread could not be read (an unread thread is never absent). Throws
 * SessionLostError or FacebookAccountRestrictedError on such a page. Read only: page.goto and snapshots, nothing else.
 */
export async function findFacebookReply(page: Page, threadId: string, afterMessageId: string | null, text: string, opts: ReplyOptions = {}): Promise<FindReplyOutcome> {
  const want = parseThreadId(threadId);
  if (!want) return { state: 'unknown', observed: 'thread_id_invalid' };
  if (!validText(text)) return { state: 'unknown', observed: 'text_invalid' };
  try {
    return await findIn(page, want, afterMessageId, text, opts);
  } finally {
    await closeBox(page, want, opts.timing ?? DEFAULT_REPLY_TIMING, opts);
  }
}

async function findIn(page: Page, want: Want, afterMessageId: string | null, text: string, opts: ReplyOptions): Promise<FindReplyOutcome> {
  const timing = opts.timing ?? DEFAULT_REPLY_TIMING;
  const clock = new Clock(timing.totalMs);
  try {
    const s = await openAndSettle(page, want, opts.expect, timing, clock, opts.memory);
    if (!s.ok) return { state: 'unknown', observed: s.code };
    let start = 0;
    if (afterMessageId !== null) {
      const at = s.messages.findIndex((m) => m.external_message_id === afterMessageId);
      if (at < 0) return { state: 'unknown', observed: 'anchor_not_visible' };
      start = at + 1;
    }
    const found = outWith(s.messages.slice(start), want.threadId, text)[0];
    return found ? { state: 'present', external_message_id: found.external_message_id } : { state: 'absent' };
  } catch (err) {
    if (err instanceof TimeUp) return { state: 'unknown', observed: 'read_time_exhausted' };
    throw err;
  }
}

/**
 * The MarketplaceAdapter shapes, for fbw-1 to wire: sendReply throws ActionOutcomeUnknownError (REPLY_<observed>) on
 * an unknown outcome and lets refusals and session stops through; findReply returns null only for a thread read in full
 * without our reply, and throws PreconditionError (FACEBOOK_REPLY_UNREADABLE:<CODE>) when the thread could not be read,
 * so the executor never takes an unread thread as "not sent".
 */
export function facebookReplyFunctions(
  timing: ReplyTiming = DEFAULT_REPLY_TIMING,
  onNote?: ReplyOptions['onNote'],
  onClosed?: ReplyOptions['onClosed'],
  memoryFor?: (ctx: AdapterContext) => ChatMemory | undefined,
): Pick<MarketplaceAdapter, 'sendReply' | 'findReply'> {
  const extra = (ctx: AdapterContext) => {
    const memory = memoryFor?.(ctx);
    return { ...(onClosed ? { onClosed } : {}), ...(memory ? { memory } : {}) };
  };
  return {
    async sendReply(ctx: AdapterContext, threadId: string, text: string): Promise<void> {
      const r = await sendFacebookReply(ctx.page, threadId, text, { timing, ...(onNote ? { onNote } : {}), ...extra(ctx) });
      if (r.outcome !== 'sent') throw new ActionOutcomeUnknownError(`REPLY_${r.observed}`);
    },
    async findReply(ctx: AdapterContext, threadId: string, afterMessageId: string | null, text: string): Promise<{ external_message_id: string } | null> {
      const r = await findFacebookReply(ctx.page, threadId, afterMessageId, text, { timing, ...extra(ctx) });
      if (r.state === 'present') return { external_message_id: r.external_message_id };
      if (r.state === 'absent') return null;
      // Upper case: a fixed code the cloud keeps on the job (its NOT_SENT_CODE), never page text.
      throw new PreconditionError(`FACEBOOK_REPLY_UNREADABLE:${r.observed.toUpperCase()}`);
    },
  };
}

export const { sendReply, findReply } = facebookReplyFunctions();
