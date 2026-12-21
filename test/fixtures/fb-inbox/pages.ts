// TEST FIXTURE pages for the Facebook inbox reader (task inb-1, D37). Synthetic buyers, synthetic listings, no real
// data. The labels follow the recorded Marketplace dock in test/fixtures/facebook-fake/thread.html ("Conversation
// titled <buyer> · <title>", "Messages in conversation titled ...", "Enter, Message sent <when> by <who>: <text>") and
// the bridge build's inbox list (div[role=button] rows of span[dir=auto] lines). The thread address /messages/t/<id>/
// and the data-message-id attribute are this fixture's assumptions: every one is UNVERIFIED against live Facebook.
// A thread page starts with Facebook's opening line ("<buyer> started this chat.", a bubble like any other in the
// recorded dock) unless the spec says the start of the history is out of view. The side conversation list (a
// navigation column of thread links) is this fixture's guess at a live layout: UNVERIFIED.
//
// Every page carries a recorder: each key, input and click event is appended to sessionStorage "__events" with the row
// and the row part (data-part: head, preview, stamp, menu) it landed on, so a test can prove the reader never typed and
// clicked only the first line of inbox rows. Each row has its own "More options" menu (as in the bridge build's list);
// a click on it opens a dialog and never the thread. Where that menu sits on a live row is UNVERIFIED.

export const SEP = ' · ';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const RECORDER = `<script>(function(){
  var log = function (e) {
    var at = function (sel) { return e.target && e.target.closest ? e.target.closest(sel) : null; };
    var t = at('[data-row]'), p = at('[data-part]');
    var all = JSON.parse(sessionStorage.getItem('__events') || '[]');
    all.push({ type: e.type, row: t ? t.getAttribute('data-row') : null, part: p ? p.getAttribute('data-part') : null, path: location.pathname });
    sessionStorage.setItem('__events', JSON.stringify(all));
  };
  ['keydown','keyup','keypress','beforeinput','input','compositionstart','paste','click','dblclick','contextmenu'].forEach(function (n) { document.addEventListener(n, log, true); });
})();</script>`;

export const page = (body: string, head = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Facebook</title>${head}</head><body>${RECORDER}${body}</body></html>`;

export interface RowSpec {
  buyer: string;
  /** The listing title after the separator; absent means a row with no listing. */
  title?: string;
  /** Where a click on the row goes (a thread id, or any path starting with "/"). */
  opens: string;
  preview?: string;
  stamp?: string;
  /** Also put a link to the thread inside the row (some layouts might). The href id may differ from `opens` on purpose. */
  hrefThreadId?: string;
  /**
   * Where the row's menu sits: after the lines (absent), over the row's centre below the first line ('centre'), or
   * over the whole row ('cover'). Either way the lines are 20px blocks and the row is 60px high.
   */
  menu?: 'centre' | 'cover';
}

const target = (opens: string) => (opens.startsWith('/') ? opens : `/messages/t/${opens}/`);

const MENU_STYLE = {
  centre: 'position:absolute;left:50%;top:25px;width:60px;height:20px;margin-left:-30px',
  cover: 'position:absolute;left:0;top:0;right:0;bottom:0',
};
/** The menu's own action: a dialog, and the click stops there (the row never sees it, so the thread does not open). */
const MENU_CLICK = "event.stopPropagation();var d=document.createElement('div');d.setAttribute('role','dialog');d.textContent='Row menu';document.body.appendChild(d)";

export function row(r: RowSpec, i: number): string {
  const head = r.title === undefined ? r.buyer : `${r.buyer}${SEP}${r.title}`;
  const link = r.hrefThreadId ? `<a href="/messages/t/${r.hrefThreadId}/" tabindex="-1"><span>open</span></a>` : '';
  const style = (css: string) => (r.menu === undefined ? '' : ` style="${css}"`);
  const line = (part: string, text: string) => `<span dir="auto" data-part="${part}"${style('display:block;height:20px;line-height:20px')}>${esc(text)}</span>`;
  return (
    `<div role="button" tabindex="0" data-row="${i}"${style('position:relative;display:block;height:60px')} onclick="location.assign(${esc(JSON.stringify(target(r.opens)))})">` +
    line('head', head) +
    line('preview', r.preview ?? 'Hi, is this available?') +
    line('stamp', r.stamp ?? '8:31 PM') +
    link +
    `<div aria-haspopup="dialog" role="button" aria-label="More options" data-part="menu"${style(r.menu === undefined ? '' : MENU_STYLE[r.menu])} onclick="${esc(MENU_CLICK)}"><span dir="auto">...</span></div></div>`
  );
}

export interface InboxPageOpts {
  /** The tab selected when the page loads (default Selling). The rows show only while Selling is selected. */
  tab?: string;
  /** The tab labels, in order (default Selling, Buying). */
  tabs?: string[];
  /** A click on a tab changes nothing (a layout the reader cannot fix with one click). */
  tabStuck?: boolean;
  noMain?: boolean;
  /** Inside the main region, after the list. */
  extra?: string;
  /** After the main region (a dialog over the page, for instance). */
  outside?: string;
}

/**
 * The inbox list with a tab list above it (fix-inbox-layout-unsupported). A tab is a role=tab element with
 * aria-selected, data-part="tab"; a click on one selects it and shows the rows only for Selling (or nothing, with
 * tabStuck). Which tab a live inbox opens on, and how its tabs are built, is UNVERIFIED.
 */
export function inboxPage(rows: RowSpec[], opts: InboxPageOpts = {}): string {
  const selected = opts.tab ?? 'Selling';
  const labels = opts.tabs ?? ['Selling', 'Buying'];
  const tabs = `<div role="tablist">${labels.map((l) => `<div role="tab" data-part="tab" aria-selected="${l === selected}"><span>${esc(l)}</span></div>`).join('')}</div>`;
  const list = rows.map(row).join('');
  const switcher = opts.tabStuck
    ? ''
    : `<script>(function(){
  var tabs = document.querySelectorAll('[role="tab"]'), list = document.getElementById('fx-list'), rows = document.getElementById('fx-rows');
  for (var i = 0; i < tabs.length; i++) tabs[i].addEventListener('click', function (e) {
    for (var j = 0; j < tabs.length; j++) tabs[j].setAttribute('aria-selected', String(tabs[j] === e.currentTarget));
    list.innerHTML = e.currentTarget.textContent.trim() === 'Selling' ? rows.innerHTML : '';
  });
})();</script>`;
  const shown = selected === 'Selling' ? list : '';
  const inner = `<h1><span dir="auto">Marketplace inbox</span></h1>${tabs}<div id="fx-list">${shown}</div><template id="fx-rows">${list}</template>${opts.extra ?? ''}`;
  return page((opts.noMain ? `<div>${inner}</div>` : `<div role="main">${inner}</div>`) + (opts.outside ?? '') + switcher);
}

export interface InfoDialogSpec {
  /** The dialog's aria-label (absent: none). */
  label?: string;
  text: string;
  /** A Close button (aria-label "Close", data-part="close"); a click removes the dialog unless closeStays. */
  close?: boolean;
  closeStays?: boolean;
  /** Other buttons, by their text. */
  buttons?: string[];
  /** A text field in the dialog (a code or a password prompt, for instance). */
  input?: boolean;
  /** role=alertdialog instead of dialog. */
  alert?: boolean;
}

/** A dialog over the inbox (a first-visit tip, a notice, a prompt). Where Facebook shows one, and how, is UNVERIFIED. */
export function infoDialog(d: InfoDialogSpec): string {
  const label = d.label === undefined ? '' : ` aria-label="${esc(d.label)}"`;
  const buttons = (d.buttons ?? []).map((b) => `<div role="button" data-part="dialog-button"><span dir="auto">${esc(b)}</span></div>`).join('');
  const input = d.input ? '<input type="text" name="code" data-part="dialog-input">' : '';
  const onClose = d.closeStays ? '' : ` onclick="this.closest('[role=dialog],[role=alertdialog]').remove()"`;
  const close = d.close ? `<div role="button" aria-label="Close" data-part="close"${onClose}><span>x</span></div>` : '';
  return `<div role="${d.alert ? 'alertdialog' : 'dialog'}"${label}><span dir="auto">${esc(d.text)}</span>${input}${buttons}${close}</div>`;
}

export interface MsgSpec {
  who: string;
  /** Absent: a bubble with no text (an attachment or the listing card). */
  text?: string;
  when?: string;
  fbId?: string;
  /** Render this bubble a second time nested inside itself (a layout duplicate). */
  nested?: boolean;
}

export interface ThreadSpec {
  buyer: string;
  title: string;
  /** The listing link(s) in the thread's header area. Absent: one link, item 1000000000001. */
  itemIds?: string[];
  messages: MsgSpec[];
  /** Override the header's and log's buyer/title (a thread whose header is not the row that opened it). */
  headerBuyer?: string;
  headerTitle?: string;
  /** Leave out the conversation header (an unsupported thread layout). */
  noHeader?: boolean;
  /**
   * The listing's price line next to the header, as the recorded dock shows it ("$70,312 - 2023 Cadillac ..."): `price`
   * is the part before " - ", the title follows. `priceLines` replaces it with these whole lines.
   */
  price?: string;
  priceLines?: string[];
  /** Only the newest messages are rendered: no opening line "<buyer> started this chat." before them. */
  partial?: boolean;
  /**
   * Facebook's conversation header inside the log, above the first message (a picture, a link, lines of text), as a
   * buyer's Marketplace chat that holds all of its messages shows it live (#374, 2026-12-07 03:34Z). Use with partial.
   */
  convoTop?: boolean;
  /** A side conversation list next to the thread: other threads' buyers and previews (buyer-written text). */
  sideList?: Array<{ buyer: string; preview: string; threadId: string }>;
  /** After load, the page's main thread is kept busy this long (a hung renderer: page.evaluate does not answer). */
  busyMs?: number;
  /** HTML inside the main region, after the thread. */
  extra?: string;
  /** HTML after the main region (a dialog over the page, for instance). */
  outside?: string;
}

function bubble(m: MsgSpec): string {
  const label = `Enter, Message sent ${m.when ?? '8:31 PM'} by ${m.who}${m.text === undefined ? '' : `: ${m.text}`}`;
  const inner = `<span dir="auto">${esc(m.text ?? '')}</span>`;
  const one = (child: string) => `<div role="button" aria-label="${esc(label)}">${inner}${child}</div>`;
  const b = m.nested ? one(one('')) : one('');
  return m.fbId ? `<div data-message-id="${esc(m.fbId)}">${b}</div>` : `<div>${b}</div>`;
}

function sideList(entries: NonNullable<ThreadSpec['sideList']>): string {
  const rows = entries.map(
    (e) =>
      `<div role="row"><a role="link" href="/messages/t/${esc(e.threadId)}/"><span dir="auto">${esc(e.buyer)}</span>` +
      `<span dir="auto">${esc(e.preview)}</span></a></div>`,
  );
  return `<div role="navigation" aria-label="Chats"><h1><span dir="auto">Chats</span></h1><div role="grid">${rows.join('')}</div></div>`;
}

export function threadPage(t: ThreadSpec): string {
  const who = t.headerBuyer ?? t.buyer;
  const title = t.headerTitle ?? t.title;
  const ids = t.itemIds ?? ['1000000000001'];
  const links = ids.map((id) => `<a href="https://www.facebook.com/marketplace/item/${id}/"><span dir="auto">${esc(title)}</span></a>`).join('');
  const header = t.noHeader ? '' : `<div aria-label="Conversation titled ${esc(who + SEP + title)}" role="banner"><h2><span dir="auto">${esc(who)}</span></h2>${links}<a href="https://www.facebook.com/marketplace/profile/2000000000001/">View buyer</a></div>`;
  const messages = t.partial ? t.messages : [{ who, text: `${who} started this chat.` }, ...t.messages];
  const top = t.convoTop
    ? `<div role="article"><div role="img" aria-label="${esc(who)}"></div><a href="https://www.facebook.com/marketplace/profile/2000000000001/"><span dir="auto">${esc(who)}</span></a><span dir="auto">You're not connected on Facebook</span><span dir="auto">Joined Facebook in 2019</span></div>`
    : '';
  const log = `<div role="grid" aria-label="Messages in conversation titled ${esc(who + SEP + title)}">${top}${messages.map(bubble).join('')}</div>`;
  const composer = `<div contenteditable="true" role="textbox" aria-label="Write to ${esc(who + SEP + title)}"></div>`;
  const side = t.sideList ? sideList(t.sideList) : '';
  const lines = t.priceLines ?? (t.price === undefined ? [] : [`${t.price} - ${title}`]);
  const priced = lines.map((l) => `<div><span dir="auto"><span>${esc(l)}</span></span></div>`).join('');
  const busy = t.busyMs
    ? `<script>addEventListener('load', function () { setTimeout(function () { var end = Date.now() + ${Number(t.busyMs)}; while (Date.now() < end) {} }, 0); });</script>`
    : '';
  return page(`<div role="main">${side}<div class="thread">${header}${priced}${log}${composer}</div>${t.extra ?? ''}</div>${t.outside ?? ''}${busy}`);
}

export const loginPage = () => page('<div><form><input name="email"><input type="password" name="pass"><button>Log in</button></form></div>');
export const checkpointPage = () => page('<div role="main"><span dir="auto">Confirm it is you</span></div>');
export const restrictedPage = () => page(`<div role="main"><span dir="auto">You're temporarily blocked</span><span dir="auto">You can't use this feature right now.</span></div>`);
