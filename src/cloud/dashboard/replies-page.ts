import { HttpError, redirect, sendBytes, sendHtml, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import { MAX_REPLY_LENGTH } from '../services/inbox.js';
import {
  bookAndSendDraft,
  draftReplyAgain,
  listReplyCards,
  sendReplyDraft,
  skipReplyDraft,
  type BookAndSendResult,
  type ReplyCard,
  type ReplyMessage,
  type SentReply,
  type SoldFollowUpCard,
  type SoldFollowUpGroup,
} from '../services/reply-drafts.js';
import { approvalWaitToday, latencyAccountChoices, salespersonKey, waitWords, type LatencyFigure } from '../services/reply-latency.js';
import { sendSoldFollowUps } from '../services/vehicle-sales.js';
import type { DashboardKit, DashboardSession } from './kit.js';
import { adminPath, badge, describeError, esc, isAdmin, renderPage } from './layout.js';
import { lookupWord } from './words.js';

/*
 * The Replies page (task dsh-reply-review, owner decision D53, 2026-12-01): "ok as long as the approve each draft isnt
 * setup wonky and easy to access" and "everything should be able to be done on the dashboard and it has too look
 * intuativly professional". One card per buyer message waiting for an answer, newest first: who wrote, about which
 * car, the last messages, and a box with the assistant's draft (or empty, with the reason in plain words). Send sends
 * exactly what is in the box; Skip leaves the buyer unanswered from here. Nothing reaches a buyer without Send.
 *
 * The forms work without the script. The script (same origin, this page's own policy allows only it) refreshes the
 * cards every 30 seconds without touching a card whose box someone typed in, and stops a second click from sending
 * twice (the server refuses a second job anyway). Buyer text is escaped and never logged.
 *
 * Sold follow-ups (task sold-1, D56/D57): when staff mark a vehicle sold, every other buyer who asked about it gets one
 * follow-up draft. They show first, one group per sold vehicle, with Send all (one job per draft through the same
 * one-click send, within the salesperson's hourly reply limit) and the usual Send, Skip and box per draft. They wait
 * for a person in every reply mode; with the mode Off they show but cannot be sent. The buyer's name is never shown.
 */

const SCRIPT_PATH = '/admin/assets/replies.js';
export const REPLIES_PATH = '/admin/replies';
/** Messages shown before "Show earlier messages". */
const SHOWN_MESSAGES = 6;
export const REFRESH_SECONDS = 30;

const PAGE_POLICY =
  "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function sendRepliesPage(ctx: RouteContext, status: number, html: string): void {
  ctx.res.setHeader('content-security-policy', PAGE_POLICY);
  ctx.res.setHeader('x-frame-options', 'DENY');
  ctx.res.setHeader('x-content-type-options', 'nosniff');
  ctx.res.setHeader('referrer-policy', 'same-origin');
  sendHtml(ctx.res, status, html);
}

/** Refusals of the reply services in plain sentences. */
const REPLY_WORDS: Readonly<Record<string, string>> = {
  BAD_REPLY_TEXT: `Write a reply of 1 to ${MAX_REPLY_LENGTH.toLocaleString('en-US')} characters before you press Send.`,
  REPLY_PLACEHOLDER: 'The reply still has a {{placeholder}} in it. Replace it with the real words before you press Send.',
  DRAFT_NOT_WAITING: 'This conversation is no longer waiting: it was sent, skipped, or the buyer wrote again. Your text was not sent.',
  DRAFT_STALE: 'The buyer wrote again, so your reply was not sent. Read the new message below.',
  DRAFT_NOT_FAILED: 'This reply already has a draft. Change it in the box, or press Skip.',
  ALREADY_ANSWERED: 'This buyer message was already answered. Nothing more was sent.',
  REVIEW_OFF: 'Review each reply is not switched on for this salesperson any more. Nothing was sent.',
  NO_SUCH_DRAFT: 'We could not find that reply. Reload the page.',
  ADMIN_ONLY: 'Only an admin can send or skip replies. Ask an admin of your dealership group.',
  WORK_PAUSED: 'Work is stopped for this dealership or for everyone. Nothing was sent. Resume work first.',
  PLATFORM_NOT_OPEN: 'Facebook posting is switched off for this salesperson. Nothing was sent.',
  PILOT_APPROVAL_REQUIRED: 'The reply could not be approved. Nothing was sent. Reload the page and press Send again.',
  ACCOUNT_NOT_READY: 'The salesperson account is not ready (it needs a check or a new sign-in). Nothing was sent.',
  DEVICE_REVOKED: "The salesperson's box is turned off. Nothing was sent.",
  ACCOUNT_DISABLED: 'The salesperson account is turned off. Nothing was sent.',
  SALE_UNDONE: 'The sale was undone, so this follow-up is no longer needed. Nothing was sent.',
  FOLLOW_UP_REDRAFTED: 'The buyer wrote again, so the follow-up was written again. Read it below, then press Send. Nothing was sent.',
  NAMES_BUYER: 'The reply names the person who bought the vehicle. Take the name out before you press Send. Nothing was sent.',
  CONVERSATION_PAUSED: 'This conversation is paused, so nothing is sent to this buyer from here. Nothing was sent.',
  NO_SUCH_SALE: 'We could not find that sale. Reload the page.',
  LEAD_NOT_LINKED: 'This conversation is not about one of our listings, so no reply is sent from here. Nothing was sent.',
  // Book and send (#482, D98): each refusal comes before anything is booked or sent.
  BOOK_AND_SEND_ONLY: 'This reply confirms a visit, so it goes out only with Book and send, after the visit is booked. Nothing was sent.',
  NOT_A_PROPOSAL: 'This reply does not book a visit. Reload the page and use Send. Nothing was booked or sent.',
  REVIEW_BOOKING_OFF: 'Book and send is switched off for this salesperson (Accounts page). Nothing was booked or sent.',
  BOOKING_TEXT_WRONG_BOOKED_TIME: 'The reply names another day or time than the visit. Keep only the visit day, date and time. Nothing was booked or sent.',
  BOOKING_TEXT_INVENTED_TIME: 'The reply names another day or time than the visit. Keep only the visit day, date and time. Nothing was booked or sent.',
  BOOKING_TEXT_INVENTED_SLOT: 'The reply names another day or time than the visit. Keep only the visit day, date and time. Nothing was booked or sent.',
  BOOKING_TEXT_SLOT_NOT_NAMED: 'The reply must say the visit day, date and time, as on the card. Nothing was booked or sent.',
  BOOKING_TEXT_EMPTY: `Write a reply of 1 to ${MAX_REPLY_LENGTH.toLocaleString('en-US')} characters before you press Book and send.`,
  BOOKING_TEXT_TOO_LONG: `Write a reply of 1 to ${MAX_REPLY_LENGTH.toLocaleString('en-US')} characters before you press Book and send.`,
  BOOKING_TEXT_PLACEHOLDER_LEFT: 'The reply still has a {{placeholder}} in it. Replace it with the real words. Nothing was booked or sent.',
};

/** Notices after a change: fixed texts only, never words taken from the address. */
const DONE_WORDS: Readonly<Record<string, string>> = {
  sent: 'Reply approved. The box sends it next. It shows under "Approved today" and says Sent only when the box confirms it is on Facebook.',
  skipped: 'Skipped. Nothing was sent to that buyer.',
  drafted: 'The assistant tried again. Check the box below.',
  already: 'This reply was already approved. Nothing more was sent.',
  booked: 'Visit booked and checked on the calendar. The reply is approved: the box sends it next. It shows under "Approved today".',
  booking: 'Booking the visit. The reply goes to the buyer only after the visit is checked on the calendar. Look again in a minute.',
  notbooked: 'The visit was not booked and nothing was sent to the buyer. The card below says why.',
  stale: 'The buyer wrote again, so nothing was booked or sent. Read the new message below.',
};

/** The notice after Send all, from its counts only (never words taken from the address). */
function sendAllWords(params: URLSearchParams): string {
  const n = (name: string) => Math.min(999, Math.max(0, Number.parseInt(params.get(name) ?? '0', 10) || 0));
  const [sent, later, again, held] = [n('sent'), n('later'), n('again'), n('held')];
  const parts = [`${sent} follow-up${sent === 1 ? '' : 's'} approved for the box.`];
  if (later) parts.push(`${later} wait${later === 1 ? 's' : ''} for the hourly reply limit: press Send all again later.`);
  if (again) parts.push(`${again} buyer${again === 1 ? '' : 's'} wrote again: read the new follow-up${again === 1 ? '' : 's'} below, then press Send.`);
  if (held) parts.push(`${held} could not be sent: press Send on ${held === 1 ? 'it' : 'each one'} to see why.`);
  return parts.join(' ');
}

const STYLE = `<style>
.rp-intro{color:#3c3850;max-width:760px}
.rp-wait{display:flex;flex-wrap:wrap;gap:8px;align-items:center;color:#3c3850;margin:0 0 12px}
.rp-done{background:#d9f2e0;padding:10px 12px;border-radius:6px}
.rp-list{display:grid;gap:14px;max-width:820px}
.rp-card{background:#fff;border:1px solid #e3dfeb;border-left:4px solid #7851A9;border-radius:8px;padding:12px 14px;min-width:0}
.rp-card.rp-failed{border-left-color:#c0392b}
.rp-card h2{margin:0 0 2px;font-size:1.1em;overflow-wrap:anywhere}
.rp-meta{margin:0 0 8px;color:#5f5a6e;font-size:.93em;overflow-wrap:anywhere}
.rp-card ol.messages{list-style:none;padding:0;margin:8px 0}
.rp-card ol.messages li{background:#f6f5f9;overflow-wrap:anywhere;max-width:85%}
.rp-card ol.messages li.out{background:#efe9f7;margin-left:auto}
.rp-card ol.messages small{display:block;margin-bottom:2px}
.rp-card details{margin:6px 0}.rp-card summary{cursor:pointer;color:#7851A9}
.rp-card textarea{max-width:100%;min-height:7em;resize:vertical;border:1px solid #cfc6de;border-radius:6px}
.rp-card label{margin:8px 0 4px;font-weight:600}
.rp-why{background:#fde4e2;padding:8px 10px;border-radius:6px;margin:8px 0}
.rp-wait{background:#ece6f5;padding:8px 10px;border-radius:6px;margin:8px 0}
.rp-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;align-items:center}
.rp-actions button{min-height:44px;padding:9px 20px;border-radius:6px;border:1px solid #cfc6de;background:#fff;font-weight:600}
.rp-actions button.rp-send{background:#7851A9;border-color:#7851A9;color:#fff}
.rp-actions button:disabled{opacity:.6;cursor:default}
.rp-count{color:#5f5a6e;font-size:.9em;margin-left:auto}
.rp-sent{margin-top:22px;max-width:820px}.rp-sent summary{cursor:pointer;font-weight:600}
.rp-sent ul{list-style:none;padding:0}.rp-sent li{background:#fff;border:1px solid #e3dfeb;border-radius:6px;padding:8px 10px;margin:6px 0;overflow-wrap:anywhere}
.rp-sent p{margin:4px 0;white-space:pre-wrap}
.rp-sold{max-width:820px;margin:0 0 22px;padding:12px 14px;border:1px solid #e3dfeb;border-radius:8px;background:#faf8fd}
.rp-sold h2{margin:0 0 4px;font-size:1.15em;overflow-wrap:anywhere}
.rp-sold .rp-list{margin-top:10px}
.rp-empty{background:#fff;border:1px dashed #cfc6de;border-radius:8px;padding:18px;text-align:center;color:#3c3850;max-width:820px}
@media (max-width:760px){.rp-actions button{flex:1 1 100%;font-size:1.05em}.rp-card ol.messages li{max-width:100%}.rp-count{margin-left:0}}
</style>`;

function messageItem(m: ReplyMessage): string {
  const who = m.from === 'buyer' ? 'Buyer' : 'You';
  return `<li${m.from === 'dealer' ? ' class="out"' : ''}><small>${esc(who)}</small>${esc(m.body)}</li>`;
}

function thread(messages: readonly ReplyMessage[]): string {
  const earlier = messages.slice(0, Math.max(0, messages.length - SHOWN_MESSAGES));
  const shown = messages.slice(earlier.length);
  const older = earlier.length
    ? `<details><summary>Show earlier messages (${earlier.length})</summary><ol class="messages">${earlier.map(messageItem).join('')}</ol></details>`
    : '';
  return `${older}<ol class="messages">${shown.map(messageItem).join('')}</ol>`;
}

/**
 * #482 (D98, owner decision D-b): a booking proposal's card. Book and send books the visit on the calendar first and
 * sends the reply only after the booking is checked; nothing is sent when it is not booked. Only an admin acts.
 */
function bookingCard(c: ReplyCard, b: NonNullable<ReplyCard['booking']>, s: DashboardSession): string {
  const action = (what: string) => adminPath('replies', c.draft_id, what);
  const vehicle = c.price ? `${c.vehicle_title}, ${c.price}` : c.vehicle_title;
  const who = `${b.slot} for ${b.for_name}`;
  const admin = isAdmin(s.staff);
  const view = {
    PROPOSED: { title: `Book ${who} and send this reply`, note: `<p class="rp-wait">Book and send puts this visit on the dealership's GHL calendar first. The reply goes to the buyer only after the visit is booked and checked on the calendar. If you change the reply, keep the same day, date and time.</p>`, button: 'Book and send', open: true },
    BOOKING: { title: `Booking ${who}`, note: '<p class="rp-wait">Booking… The reply goes to the buyer only after the visit is checked on the calendar. Press Check again to look now.</p>', button: 'Check again', open: false },
    BOOKED: { title: `Booked ${who}: send the reply`, note: '<p class="rp-wait">The visit is on the calendar. The reply you approved has not gone to the buyer yet. Press Send the reply.</p>', button: 'Send the reply', open: false },
    CHECKING: { title: `Checking the booking of ${who}`, note: `<p class="rp-why">${esc(c.reason ?? '')} Press Check again to look at the calendar again. No reply is sent until the visit is confirmed.</p>`, button: 'Check again', open: false },
    NOT_BOOKED: { title: `Not booked: ${who}`, note: `<p class="rp-why">${esc(c.reason ?? '')} Write the reply yourself below${c.can_draft_again ? ', or press Draft again for other times' : ''}.</p>`, button: null, open: true },
  }[b.stage];
  const editable = admin && view.open;
  const box = `<label for="reply-${esc(c.draft_id)}">Your reply</label>
<textarea id="reply-${esc(c.draft_id)}" name="text" rows="5" maxlength="${MAX_REPLY_LENGTH}" required${editable ? '' : ' readonly'}>${esc(c.text)}</textarea>`;
  const main = view.button ? `<button type="submit" class="rp-send">${esc(view.button)}</button>` : '<button type="submit" class="rp-send">Send</button>';
  const skip = b.stage === 'PROPOSED' || b.stage === 'NOT_BOOKED' ? `<button type="submit" formaction="${esc(action('skip'))}" formnovalidate>Skip</button>` : '';
  const again = c.can_draft_again ? `<button type="submit" formaction="${esc(action('draft-again'))}" formnovalidate>Draft again</button>` : '';
  const buttons = admin ? `<div class="rp-actions">${main}${skip}${again}<span class="rp-count" aria-live="polite"></span></div>` : '<p><small>Only an admin can book visits and send replies.</small></p>';
  const target = view.button ? action('book-and-send') : action('send');
  return `<article class="rp-card${b.stage === 'NOT_BOOKED' || b.stage === 'CHECKING' ? ' rp-failed' : ''}" data-draft="${esc(c.draft_id)}">
<h2>${esc(view.title)}</h2>
<p class="rp-meta">${esc(c.buyer_first_name)} about ${esc(vehicle)} · Salesperson ${esc(c.account_name)} · ${esc(c.dealership_name)}</p>
${thread(c.messages)}${view.note}
<form method="post" action="${esc(target)}"><input type="hidden" name="csrf" value="${esc(s.csrf)}">${box}${buttons}</form>
</article>`;
}

function card(c: ReplyCard | SoldFollowUpCard, s: DashboardSession): string {
  if (c.booking) return bookingCard(c, c.booking, s);
  const action = (what: string) => adminPath('replies', c.draft_id, what);
  const vehicle = c.price ? `${c.vehicle_title}, ${c.price}` : c.vehicle_title;
  const status =
    c.state === 'FAILED'
      ? `<p class="rp-why">No draft: ${esc(c.reason ?? '')} Write the reply yourself below${c.can_draft_again ? ', or ask the assistant again' : ''}.</p>`
      : c.state === 'DRAFTING'
        ? `<p class="rp-wait">The assistant is writing a reply. You can also write it yourself below.</p>`
        : '';
  const admin = isAdmin(s.staff);
  const canSend = !('can_send' in c) || c.can_send;
  const off = canSend ? '' : '<p class="rp-wait">Review each reply is off for this salesperson. Switch it on (Accounts page) to send this follow-up.</p>';
  const box = `<label for="reply-${esc(c.draft_id)}">Your reply</label>
<textarea id="reply-${esc(c.draft_id)}" name="text" rows="5" maxlength="${MAX_REPLY_LENGTH}" required${admin ? '' : ' readonly'}>${esc(c.text)}</textarea>`;
  const buttons = admin
    ? `<div class="rp-actions">${canSend ? '<button type="submit" class="rp-send">Send</button>' : ''}<button type="submit" formaction="${esc(action('skip'))}" formnovalidate>Skip</button>${
        c.can_draft_again ? `<button type="submit" formaction="${esc(action('draft-again'))}" formnovalidate>Draft again</button>` : ''
      }<span class="rp-count" aria-live="polite"></span></div>`
    : '<p><small>Only an admin can send or skip replies.</small></p>';
  return `<article class="rp-card${c.state === 'FAILED' ? ' rp-failed' : ''}" data-draft="${esc(c.draft_id)}">
<h2>${esc(c.buyer_first_name)} about ${esc(vehicle)}</h2>
<p class="rp-meta">Salesperson ${esc(c.account_name)} · ${esc(c.dealership_name)}</p>
${thread(c.messages)}${status}${off}
<form method="post" action="${esc(action('send'))}"><input type="hidden" name="csrf" value="${esc(s.csrf)}">${box}${buttons}</form>
</article>`;
}

function sentItem(r: SentReply): string {
  const tone = r.tone === 'neutral' ? 'plain' : r.tone;
  return `<li><strong>${esc(r.buyer_first_name)}</strong> about ${esc(r.vehicle_title)} · ${esc(r.account_name)} ${badge(r.status, tone)}
${r.booked_visit ? `<p><strong>Visit booked: ${esc(r.booked_visit)}</strong></p>` : ''}<p>${esc(r.text)}</p><small>${r.sent_by ? `Approved by ${esc(r.sent_by)} · ` : ''}${esc(timeText(r.decided_at))}</small></li>`;
}

const timeText = (value: string) => `${value.slice(0, 16).replace('T', ' ')} UTC`;

/** One sold vehicle: its follow-ups waiting, with Send all for an admin. */
function soldGroup(g: SoldFollowUpGroup, s: DashboardSession): string {
  const sendable = g.cards.filter((c) => c.can_send).length;
  const sendAll =
    isAdmin(s.staff) && sendable > 0
      ? `<form method="post" action="${esc(adminPath('replies', 'sold', g.sale_id, 'send-all'))}" class="rp-actions"><input type="hidden" name="csrf" value="${esc(s.csrf)}"><button type="submit" class="rp-send">Send all (${sendable})</button></form>`
      : '';
  return `<section class="rp-sold" data-sale="${esc(g.sale_id)}">
<h2>Sold: ${esc(g.vehicle_title)}</h2>
<p class="rp-meta">These buyers asked about it. Each follow-up says it sold and names similar cars in stock now. ${
    isAdmin(s.staff) ? 'Change any of them, then press Send on each or Send all.' : 'An admin of your dealership group sends them.'
  }</p>
${sendAll}<div class="rp-list rp-sold-list">${g.cards.map((c) => card(c, s)).join('')}</div>
</section>`;
}

function body(cards: { waiting: ReplyCard[]; sold: SoldFollowUpGroup[]; sentToday: SentReply[] }, s: DashboardSession, done: string | undefined): string {
  const notice = done ? `<p class="rp-done" role="status">${esc(done)}</p>` : '';
  const sold = cards.sold.map((g) => soldGroup(g, s)).join('');
  const waiting = cards.waiting.length
    ? `<div class="rp-list">${cards.waiting.map((c) => card(c, s)).join('')}</div>`
    : cards.sold.length
      ? ''
      : `<p class="rp-empty" data-testid="replies-empty">No replies waiting.</p>`;
  const sent = `<details class="rp-sent" id="replies-sent"><summary>Approved today (${cards.sentToday.length})</summary>${
    cards.sentToday.length ? `<ul>${cards.sentToday.map(sentItem).join('')}</ul>` : '<p>Nothing approved from this page in the last 24 hours.</p>'
  }</details>`;
  return `${STYLE}<p class="rp-intro">The assistant writes a reply to each new buyer message. Read it, change it if you like, then press <strong>Send</strong>. Nothing reaches a buyer until someone presses Send. <strong>Skip</strong> leaves the message for you to answer on Facebook.</p>
${notice}<div id="replies-live">${sold}${waiting}${sent}</div>
<script src="${SCRIPT_PATH}" defer></script>`;
}

/**
 * #471: the typical wait for approval today (draft ready to a person's Send or Skip, the median), for the chosen salesperson
 * or everyone the person sees. A GET form: it works without the script, and the refresh never touches it.
 */
function waitLine(choices: ReadonlyArray<{ account_id: string; display_name: string }>, chosen: string, figure: LatencyFigure): string {
  const options = choices
    .map((c) => `<option value="${esc(salespersonKey(c.account_id))}"${c.account_id === chosen ? ' selected' : ''}>${esc(c.display_name)}</option>`)
    .join('');
  const words =
    figure.median_seconds === null
      ? 'No reply was decided yet today.'
      : `Typical wait for approval today: ${waitWords(figure.median_seconds)}`;
  const detail = figure.median_seconds === null ? '' : ` <small>(${figure.count} decided today · 9 in 10 within ${esc(waitWords(figure.p90_seconds))})</small>`;
  return `<form method="get" action="${REPLIES_PATH}" class="rp-wait" data-testid="reply-wait"><label>Salesperson <select name="who"><option value="">Everyone</option>${options}</select></label> <button type="submit">Show</button> <span>${esc(words)}</span>${detail}</form>`;
}

/** A refusal shown on the Replies page itself, above the current cards. */
async function showRefusal(ctx: RouteContext, cloud: Cloud, s: DashboardSession, err: unknown): Promise<void> {
  if (!(err instanceof HttpError)) throw err;
  const text = lookupWord(REPLY_WORDS, err.code) ?? describeError(err).text;
  const cards = await listReplyCards(cloud, s.staff);
  const page = `<p class="problem" role="alert">${esc(text)}</p>${body(cards, s, undefined)}`;
  sendRepliesPage(ctx, err.status, renderPage({ title: 'Replies', staff: s.staff, csrf: s.csrf, body: page, path: REPLIES_PATH, platformStatus: s.platformStatus, replyCount: s.replyCount }));
}

export function registerReplyPages(kit: DashboardKit, router: Router, cloud: Cloud): void {
  router.get(SCRIPT_PATH, ({ res }) => {
    res.setHeader('x-content-type-options', 'nosniff');
    sendBytes(res, 'text/javascript; charset=utf-8', Buffer.from(REPLIES_JS, 'utf8'));
  });

  kit.page(REPLIES_PATH, async (ctx, s) => {
    const cards = await listReplyCards(cloud, s.staff);
    const doneKey = ctx.url.searchParams.get('done') ?? '';
    const done = doneKey === 'sold' ? sendAllWords(ctx.url.searchParams) : lookupWord(DONE_WORDS, doneKey);
    // #471: the salesperson is chosen by key (the page shows no ids); one this person does not see does not exist (404).
    const choices = await latencyAccountChoices(cloud.db, s.staff);
    const who = ctx.url.searchParams.get('who') ?? '';
    const chosen = who ? choices.find((c) => salespersonKey(c.account_id) === who)?.account_id : '';
    if (chosen === undefined) throw new HttpError(404, 'NOT_FOUND');
    const wait = waitLine(choices, chosen, await approvalWaitToday(cloud, s.staff, { accountId: chosen }));
    sendRepliesPage(ctx, 200, renderPage({ title: 'Replies', staff: s.staff, csrf: s.csrf, body: wait + body(cards, s, done), path: REPLIES_PATH, platformStatus: s.platformStatus, replyCount: s.replyCount }));
  });

  kit.action(`${REPLIES_PATH}/:draftId/send`, async (ctx, s, form) => {
    let created: boolean;
    try {
      ({ created } = await sendReplyDraft(cloud, s.staff, { draftId: ctx.params['draftId']!, text: form.get('text') }));
    } catch (err) {
      return showRefusal(ctx, cloud, s, err);
    }
    // A second press (a double click, another tab) makes no second job and says so.
    redirect(ctx.res, `${REPLIES_PATH}?done=${created ? 'sent' : 'already'}`);
  });

  // #482 (D98): Book and send of a booking proposal; a second press resumes or returns the stored outcome.
  kit.action(`${REPLIES_PATH}/:draftId/book-and-send`, async (ctx, s, form) => {
    let r: BookAndSendResult;
    try {
      r = await bookAndSendDraft(cloud, s.staff, { draftId: ctx.params['draftId']!, text: form.get('text') }, {});
    } catch (err) {
      return showRefusal(ctx, cloud, s, err);
    }
    const done = r.state === 'SENT' ? (r.created ? 'booked' : 'already') : r.state === 'STALE' ? 'stale' : r.state === 'BOOKING' ? 'booking' : 'notbooked';
    redirect(ctx.res, `${REPLIES_PATH}?done=${done}`);
  });

  kit.action(`${REPLIES_PATH}/sold/:saleId/send-all`, async (ctx, s) => {
    let r: Awaited<ReturnType<typeof sendSoldFollowUps>>;
    try {
      r = await sendSoldFollowUps(cloud, s.staff, ctx.params['saleId']!);
    } catch (err) {
      return showRefusal(ctx, cloud, s, err);
    }
    const held = r.refused.length ? `&held=${r.refused.length}` : '';
    redirect(ctx.res, `${REPLIES_PATH}?done=sold&sent=${r.sent.length}&later=${r.waiting_for_limit}&again=${r.redrafted}${held}`);
  });

  kit.action(`${REPLIES_PATH}/:draftId/skip`, async (ctx, s) => {
    try {
      await skipReplyDraft(cloud, s.staff, ctx.params['draftId']!);
    } catch (err) {
      return showRefusal(ctx, cloud, s, err);
    }
    redirect(ctx.res, `${REPLIES_PATH}?done=skipped`);
  });

  kit.action(`${REPLIES_PATH}/:draftId/draft-again`, async (ctx, s) => {
    try {
      await draftReplyAgain(cloud, s.staff, ctx.params['draftId']!);
    } catch (err) {
      return showRefusal(ctx, cloud, s, err);
    }
    redirect(ctx.res, `${REPLIES_PATH}?done=drafted`);
  });
}

/**
 * The page's script. Every 30 seconds it reads this page again and swaps in the fresh cards, except a card whose box
 * the person typed in or is in (kept as it is, with its text); the menu count follows. A form sends once: its buttons
 * are disabled after the first press. No buyer text leaves the page; nothing is logged.
 */
const REPLIES_JS = `(function () {
  'use strict';
  if (!document.getElementById('replies-live')) return;
  var touched = {};
  function cardOf(el) { return el && el.closest ? el.closest('[data-draft]') : null; }
  document.addEventListener('input', function (e) {
    var c = cardOf(e.target);
    if (c && e.target.name === 'text') touched[c.getAttribute('data-draft')] = true;
  });
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form.getAttribute('data-busy')) { e.preventDefault(); return; }
    form.setAttribute('data-busy', '1');
    setTimeout(function () {
      var buttons = form.querySelectorAll('button');
      for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;
    }, 0);
  });
  function keepers() {
    var keep = {};
    var cards = document.querySelectorAll('#replies-live [data-draft]');
    for (var i = 0; i < cards.length; i++) {
      var id = cards[i].getAttribute('data-draft');
      var box = cards[i].querySelector('textarea');
      if (touched[id] || (box && document.activeElement === box)) keep[id] = cards[i];
    }
    return keep;
  }
  function refresh() {
    if (document.querySelector('form[data-busy]')) return;
    fetch(location.pathname, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok && !r.redirected ? r.text() : null; })
      .then(function (html) {
        if (!html || document.querySelector('form[data-busy]')) return;
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var fresh = doc.getElementById('replies-live');
        var current = document.getElementById('replies-live');
        if (!fresh || !current) return;
        var next = document.importNode(fresh, true);
        var keep = keepers();
        var placed = {};
        var cards = next.querySelectorAll('[data-draft]');
        for (var i = 0; i < cards.length; i++) {
          var id = cards[i].getAttribute('data-draft');
          if (keep[id]) { cards[i].parentNode.replaceChild(keep[id], cards[i]); placed[id] = true; }
        }
        var list = next.querySelector('.rp-list:not(.rp-sold-list)');
        for (var k in keep) {
          if (placed[k]) continue;
          if (!list) {
            list = document.createElement('div');
            list.className = 'rp-list';
            var empty = next.querySelector('[data-testid="replies-empty"]');
            if (empty) empty.parentNode.replaceChild(list, empty); else next.insertBefore(list, next.firstChild);
          }
          list.insertBefore(keep[k], list.firstChild);
        }
        var openSent = current.querySelector('#replies-sent');
        var nextSent = next.querySelector('#replies-sent');
        if (openSent && nextSent && openSent.open) nextSent.open = true;
        current.parentNode.replaceChild(next, current);
        var oldLink = document.querySelector('nav a[href="${REPLIES_PATH}"]');
        var newLink = doc.querySelector('nav a[href="${REPLIES_PATH}"]');
        if (oldLink && newLink) oldLink.innerHTML = newLink.innerHTML;
      })
      .catch(function () {});
  }
  setInterval(refresh, ${REFRESH_SECONDS * 1000});
})();
`;
