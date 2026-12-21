// TEST FIXTURE: the real Marketplace inbox as seen live on 2026-12-04 (box 1, the pilot account). A row of the inbox
// opens its thread as a chat box on the inbox page: the address stays /marketplace/inbox/, the row has no thread link
// and the box has none either. Boxes opened earlier stay open beside the new one (at most two here), also after a
// reload. Synthetic buyers and listings, no real data. The box itself (header, message log, composer, listing link)
// is the recorded dock of pages.ts; how a live composer sends is still UNVERIFIED until a supervised live send.
import type { BrowserContext, Route } from 'playwright';
import { page as fixturePage, SEP, threadPage, type ThreadSpec } from './pages.js';

export const FB = 'https://www.facebook.com';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const keyOf = (t: Pick<ThreadSpec, 'buyer' | 'title'>) => `${t.buyer}${SEP}${t.title}`;

const SCRIPT = `<script>(function(){
  var docks = document.getElementById('docks');
  var open = function (key, done) {
    fetch('/__box?key=' + encodeURIComponent(key)).then(function (r) { return r.text(); }).then(function (html) {
      var old = docks.querySelectorAll('[data-key]');
      for (var i = 0; i < old.length; i++) if (old[i].getAttribute('data-key') === key) old[i].remove();
      var w = document.createElement('div');
      w.setAttribute('data-key', key);
      w.innerHTML = html;
      docks.appendChild(w);
      var lz = w.querySelector('[data-lazy="1"],[data-virtual="bottom"]');
      if (lz) lz.scrollTop = lz.scrollHeight;
      var all = docks.querySelectorAll('[data-key]');
      for (var j = 0; j < all.length - 2; j++) all[j].remove();
      var keys = [];
      var now = docks.querySelectorAll('[data-key]');
      for (var k = 0; k < now.length; k++) keys.push(now[k].getAttribute('data-key'));
      localStorage.setItem('__docks', JSON.stringify(keys));
      if (done) done();
    });
  };
  var saved = JSON.parse(localStorage.getItem('__docks') || '[]');
  var next = function (i) { if (i < saved.length) open(saved[i], function () { next(i + 1); }); };
  next(0);
  document.addEventListener('click', function (e) {
    var shut = e.target && e.target.closest ? e.target.closest('[aria-label="Close chat"]') : null;
    var shutBox = shut ? shut.closest('[data-key]') : null;
    if (shutBox) {
      var shutKey = shutBox.getAttribute('data-key');
      fetch('/__close?key=' + encodeURIComponent(shutKey));
      shutBox.remove();
      var left = [];
      var still = docks.querySelectorAll('[data-key]');
      for (var sk = 0; sk < still.length; sk++) left.push(still[sk].getAttribute('data-key'));
      localStorage.setItem('__docks', JSON.stringify(left));
      return;
    }
    var row = e.target && e.target.closest ? e.target.closest('[data-open]') : null;
    if (row && !e.target.closest('[data-part="menu"]')) open(row.getAttribute('data-open'));
  });
  document.addEventListener('scroll', function (e) {
    var l = e.target;
    var vv = l && l.getAttribute ? l.getAttribute('data-virtual') : null;
    if (vv) {
      // A virtual box: moved to its top it draws the start and drops the newest; moved to its bottom, the reverse.
      var vbox = l.closest('[data-key]');
      var part = vv === 'bottom' && l.scrollTop <= 0 ? 'top' : vv === 'top' && l.scrollTop + l.clientHeight >= l.scrollHeight - 1 ? 'bottom' : null;
      if (!part || !vbox) return;
      l.setAttribute('data-virtual', 'moving');
      fetch('/__box?part=' + part + '&key=' + encodeURIComponent(vbox.getAttribute('data-key'))).then(function (r) { return r.text(); }).then(function (html) {
        vbox.innerHTML = html;
        var nl = vbox.querySelector('[data-virtual="bottom"]');
        if (nl) nl.scrollTop = nl.scrollHeight;
      });
      return;
    }
    if (!l || !l.getAttribute || l.getAttribute('data-lazy') !== '1' || l.scrollTop > 0) return;
    var box = l.closest('[data-key]');
    l.setAttribute('data-lazy', '0');
    fetch('/__box?full=1&key=' + encodeURIComponent(box.getAttribute('data-key'))).then(function (r) { return r.text(); }).then(function (html) { box.innerHTML = html; });
  }, true);
  document.addEventListener('input', function (e) {
    // A composer that grows as text goes in, and a log that does not stay at its bottom (composerGrowPx).
    var c = e.target && e.target.closest ? e.target.closest('[contenteditable="true"][role="textbox"]') : null;
    var gb = c ? c.closest('[data-key]') : null;
    var gl = gb ? gb.querySelector('[data-grow]') : null;
    if (gl) gl.scrollTop = Math.max(1, gl.scrollHeight - gl.clientHeight - Number(gl.getAttribute('data-grow')));
  }, true);
  document.addEventListener('keydown', function (e) {
    var c = e.target && e.target.closest ? e.target.closest('[contenteditable="true"][role="textbox"]') : null;
    if (!c || e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    var text = (c.textContent || '').replace(/\\u00a0/g, ' ').trim();
    if (!text) return;
    var box = c.closest('[data-key]');
    c.textContent = '';
    fetch('/__send', { method: 'POST', body: JSON.stringify({ key: box.getAttribute('data-key'), text: text }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res.show) return;
        if (res.redraw) {
          fetch('/__box?key=' + encodeURIComponent(box.getAttribute('data-key'))).then(function (r) { return r.text(); }).then(function (html) {
            box.innerHTML = html;
            var lz = box.querySelector('[data-lazy="1"],[data-virtual="bottom"]');
            if (lz) lz.scrollTop = lz.scrollHeight;
          });
          return;
        }
        var log = box.querySelector('[aria-label^="Messages in conversation titled "]');
        var holder = document.createElement('div');
        var b = document.createElement('div');
        b.setAttribute('role', 'button');
        b.setAttribute('aria-label', 'Enter, Message sent Just now by You: ' + res.show);
        var s = document.createElement('span');
        s.setAttribute('dir', 'auto');
        s.textContent = res.show;
        b.appendChild(s);
        holder.appendChild(b);
        log.appendChild(holder);
        // As Facebook does after a send: the log shows its newest message.
        if (log.getAttribute('data-virtual')) log.scrollTop = log.scrollHeight;
      });
  });
})();</script>`;

/** One account's fake Facebook whose inbox opens threads as chat boxes. `threads` are the inbox's rows, in order. */
export class FakeDockFacebook {
  readonly sends: { key: string; text: string }[] = [];
  /** deliver: the box shows our message; record_only: the server keeps it, the box never shows it. */
  mode: 'deliver' | 'record_only' = 'deliver';
  /** Rows shown that are not threads (a notice row, a row with no listing). */
  extraRows: string[] = [];
  /** The header's Messenger chats panel is open over the inbox until a click beside it. */
  chatsPanelOpen = false;
  /** The chats panel is in the page but not shown (seen live with an unread chat). */
  chatsPanelHidden = false;
  /** The header's Notifications panel: 'hidden' is in the page but not shown (seen live with an unread notification), 'open' is on screen. */
  notifications: 'none' | 'hidden' | 'open' = 'none';
  /**
   * A notification in that panel and its link. Seen live 2026-12-13 (#506): a "login from a new device" notification
   * links to /login_alerts/start/ (its query names login_alerts_new_device). Null: only the panel's See all link.
   */
  notificationLink: string | null = null;
  /** The panel holds a password field or a form (never seen live; the rules that keep such a panel a stop). */
  notificationsField: 'none' | 'password' | 'form' = 'none';
  /**
   * Issue #356: the inbox page also has the header's Messenger button and panel, as on the real page (the inbox tab's
   * watch read the button's count on the parked /marketplace/inbox/ page live, 2026-12-06). Off for the page-mode tests.
   */
  inboxHeader = false;
  /** How often the inbox page was loaded. */
  inboxLoads = 0;
  /**
   * #374: rows (by index) whose lines sit inside a link to a profile. 'head': the first line (buyer · title) only, the
   * shape suspected live 2026-12-08, where one row's click opened the salesperson's own profile on every read; 'all':
   * every line of the row. A click on such a line leaves the inbox for the profile page.
   */
  profileLinks: Map<number, 'head' | 'all'> = new Map();
  /** How often a profile page was loaded. */
  profileLoads = 0;
  constructor(readonly threads: ThreadSpec[]) {}

  /** The header's Notifications panel as set by notifications, notificationLink and notificationsField ('' for none). */
  private notesPanel(): string {
    if (this.notifications === 'none') return '';
    const style = this.notifications === 'hidden' ? ' style="visibility:hidden;position:fixed;top:0;right:0"' : ' style="position:fixed;top:0;right:0;width:300px;height:300px;background:#fff"';
    const note = this.notificationLink === null ? '' : '<div role="row"><a href="' + this.notificationLink + '" role="link">A login from a new device</a></div>';
    const field = this.notificationsField === 'password' ? '<input type="password" aria-label="Password">' : this.notificationsField === 'form' ? '<form><input type="text" aria-label="Code"></form>' : '';
    return '<div role="dialog" aria-label="Notifications" id="notes"' + style + '><h2>Notifications</h2>' + note + field + '<a href="/notifications/">See all</a></div>';
  }

  private inbox(): string {
    const line = (part: string, text: string) => `<span dir="auto" data-part="${part}">${esc(text)}</span>`;
    const toProfile = (html: string) => `<a href="/salesperson.10001/" data-part="profile">${html}</a>`;
    const rows = this.threads.map((t, i) => {
      const link = this.profileLinks.get(i);
      const head = line('head', keyOf(t));
      const rest = `${line('preview', 'Hi, is this available?')}${line('stamp', '8:31 PM')}`;
      const lines = link === 'all' ? toProfile(head + rest) : link === 'head' ? toProfile(head) + rest : head + rest;
      return (
        `<div role="button" tabindex="0" data-row="${i}" data-open="${esc(keyOf(t))}">${lines}` +
        `<div aria-haspopup="dialog" role="button" aria-label="More options" data-part="menu"><span dir="auto">...</span></div></div>`
      );
    });
    const extra = this.extraRows.map((h, i) => `<div role="button" tabindex="0" data-row="x${i}">${line('head', h)}${line('preview', 'A notice')}${line('stamp', '8:00 PM')}</div>`);
    const tabs = '<div role="tablist"><div role="tab" data-part="tab" aria-selected="true"><span>Selling</span></div><div role="tab" data-part="tab" aria-selected="false"><span>Buying</span></div></div>';
    const pop = this.inboxHeader ? this.popup() : { header: '', panel: '', script: '' };
    return fixturePage(`${pop.header}<div role="main"><h1><span dir="auto">Marketplace inbox</span></h1>${tabs}<div id="fx-list">${[...extra, ...rows].join('')}</div></div>${pop.panel}<div id="docks"></div>${pop.script}${this.chatsPanelOpen || this.chatsPanelHidden ? '<div role="dialog" aria-label="Messenger" id="chats"' + (this.chatsPanelHidden ? ' style="visibility:hidden;position:fixed;top:0;right:0"' : '') + '>' + '<input type="search" aria-label="Search Messenger"><div role="tablist"><div role="tab" aria-selected="true">All</div><div role="tab" aria-selected="false">Unread</div></div><div role="grid"><a href="/messages/t/900000000001/">Someone: your code is ready</a></div></div>' + (this.chatsPanelHidden ? '' : '<script>document.addEventListener("click",function(e){var c=document.getElementById("chats");if(c&&!c.contains(e.target))c.remove();});</script>') : ''}${this.notesPanel()}${SCRIPT}`);
  }

  /**
   * Facebook's home page with the header's Messenger button and panel, to the structure the pop-up probe recorded live
   * on 2026-12-05: the 40 px icon with its 19 px count badge (both a button with the same label), a dialog "Messenger"
   * with tabs and a grid of chats whose first row is the Marketplace row (a button, no link); a click on it adds a
   * second grid (rows "buyer · title", preview, "·", time, one thread link each) and a Back button. ASSUMED, not seen
   * live: a click on a Marketplace row opens the chat box and closes the panel (popupStaysOpen: it stays).
   */
  popupStaysOpen = false;
  /** The account has personal chats only: the panel shows no Marketplace row. */
  popupNoMarketplace = false;
  /** How often the home page was loaded. */
  homeLoads = 0;
  private home(): string {
    const pop = this.popup();
    return fixturePage(`${pop.header}<div role="main"><h1><span dir="auto">Home</span></h1></div>${pop.panel}<div id="docks"></div>${pop.script}${this.notesPanel()}${SCRIPT}`);
  }

  /** The header's Messenger button, the panel's slot and the panel's script (home, and the inbox page with inboxHeader). */
  private popup(): { header: string; panel: string; script: string } {
    const line = (text: string) => `<span dir="auto">${esc(text)}</span>`;
    const personal = [1, 2].map((n) => `<div role="row"><div role="gridcell"><a href="/messages/e2ee/t/90000000000000${n}/">${line(`Friend ${n}`)}${line('See you then')}${line('·')}${line('2h')}</a></div><div role="gridcell"><div role="button" aria-haspopup="menu" aria-label="Menu">.</div></div></div>`);
    const market = this.popupNoMarketplace ? '' : `<div role="row"><div role="gridcell"><div role="button" id="fx-market">${line('Marketplace')}${line(`${this.threads.length} new messages`)}</div></div></div>`;
    const rows = this.threads.map(
      (t, i) =>
        `<div role="row"><div role="gridcell"><a href="/messages/t/80000000000000${i}/" data-open="${esc(keyOf(t))}" onclick="return false">${line(keyOf(t))}${line('Hi, is this available?')}${line('·')}${line('1h')}</a></div>` +
        `<div role="gridcell"><div role="button" aria-haspopup="menu" aria-label="Menu" data-part="menu">.</div></div></div>`,
    );
    const script = `<script>(function(){
      var slot = document.getElementById('fx-panel'), open = false, staysOpen = ${this.popupStaysOpen};
      var render = function (folder) {
        slot.innerHTML = !open ? '' : '<div role="dialog" aria-label="Messenger" style="position:fixed;top:56px;right:8px;width:360px;height:520px;background:#fff;overflow:auto">' +
          '<div role="button" aria-label="Options">o</div><a aria-label="See all in Messenger" href="/messages/t/">s</a>' +
          '<input aria-label="Search Messenger">' +
          '<div role="tablist"><div role="tab" aria-selected="true">All</div><div role="tab" aria-selected="false">Unread</div></div>' +
          '<div role="grid"' + (folder ? ' style="display:none"' : '') + '>' + ${JSON.stringify(market + personal.join(''))} + '</div>' +
          (folder ? '<div role="button" aria-label="Back" id="fx-back">b</div><div role="grid">' + ${JSON.stringify(rows.join(''))} + '</div>' : '') + '</div>';
      };
      document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        if (t.closest('[data-fx="messenger"]')) { open = !open; render(false); return; }
        if (t.closest('#fx-market')) { render(true); return; }
        if (t.closest('#fx-back')) { render(false); return; }
        if (t.closest('[data-open]') && !t.closest('[data-part="menu"]') && !staysOpen) { setTimeout(function () { open = false; render(false); }, 0); }
      }, true);
    })();</script>`;
    const header =
      '<div role="navigation" aria-label="Account controls">' +
      '<div role="button" data-fx="messenger" aria-haspopup="dialog" aria-label="Messenger, 1 unread" style="position:fixed;top:8px;right:120px;width:40px;height:40px;background:#ddd"></div>' +
      '<div role="button" data-fx="messenger" aria-haspopup="dialog" aria-label="Messenger, 1 unread" style="position:fixed;top:2px;right:115px;width:19px;height:19px;background:red"></div>' +
      '</div>';
    return { header, panel: '<div id="fx-panel"></div>', script };
  }

  /** The chat box of one thread as it renders now (server-kept messages included). */
  private box(key: string, full = false, part: 'top' | 'bottom' = 'bottom'): string | null {
    const t = this.threads.find((x) => keyOf(x) === key);
    if (!t) return null;
    if (this.virtualWindow !== null && t.messages.length > this.virtualWindow) {
      // Seen live 2026-12-08 (#374, Pilot Dealer): the 250 px chat box draws only part of a long conversation. At its bottom
      // the newest messages without the start; moved to its top, the start (Facebook's conversation header) and the
      // first messages, the newest ones dropped. Never both.
      const n = this.virtualWindow;
      const shown = part === 'top' ? { ...t, partial: true, convoTop: true, messages: t.messages.slice(0, n) } : { ...t, partial: true, messages: t.messages.slice(-n) };
      const vm = /<div class="thread">[\s\S]*<\/div>(?=<\/div><\/body>)/.exec(threadPage(shown));
      if (!vm) return null;
      const grow = this.composerGrowPx ? ` data-grow="${this.composerGrowPx}"` : '';
      let html = vm[0].replace('aria-label="Messages in conversation titled ', `data-virtual="${part}"${grow} style="display:block;height:40px;overflow:auto" aria-label="Messages in conversation titled `);
      if (this.closeButton) html = html.replace('<div class="thread">', '<div class="thread"><div role="button" tabindex="0" aria-label="Close chat" style="width:16px;height:16px">x</div>');
      return html;
    }
    // Seen live 2026-12-05: a long conversation's box shows only its newest messages; the earlier ones come when the
    // log is moved to its top. lazyNewest: how many messages such a box shows at first (all of them when absent).
    const lazy = !full && this.lazyNewest !== null && t.messages.length > this.lazyNewest;
    const shown = lazy ? { ...t, partial: true, messages: t.messages.slice(-this.lazyNewest!) } : t;
    const m = /<div class="thread">[\s\S]*<\/div>(?=<\/div><\/body>)/.exec(threadPage(shown));
    if (!m) return null;
    // #374: Facebook's chat box has its own Close button (the reader and the sender close the box with it).
    if (this.closeButton) m[0] = m[0].replace('<div class="thread">', '<div class="thread"><div role="button" tabindex="0" aria-label="Close chat" style="width:16px;height:16px">x</div>');
    return lazy ? m[0].replace('aria-label="Messages in conversation titled ', 'data-lazy="1" style="display:block;height:40px;overflow:auto" aria-label="Messages in conversation titled ') : m[0];
  }
  lazyNewest: number | null = null;
  /**
   * #374: how many messages a virtual box draws (live: the start or the newest part of a long chat, never both). A
   * thread with more messages opens at its bottom; moving its log to the top draws the first ones (topLoads), back to
   * the bottom the newest (bottomLoads). null: off.
   */
  virtualWindow: number | null = null;
  topLoads = 0;
  bottomLoads = 0;
  /** #374 review: typing moves a virtual box's log this many px up from its bottom (a growing composer). 0: off. */
  composerGrowPx = 0;
  /** #374: each box has a "Close chat" button; a click on it removes the box (closes records which). Off: no button. */
  closeButton = false;
  /** The boxes closed with their Close button, by key, in order. */
  readonly closes: string[] = [];
  /**
   * Seen live 2026-12-07 19:45Z (#374): after our send, a long conversation's box shows only its newest messages again,
   * so its start is gone until the log is moved to its top once more. redrawAfterSend: the box is drawn anew (as
   * lazyNewest says) instead of our message being added to it.
   */
  redrawAfterSend = false;
  /** How often a box asked for its earlier messages. */
  earlierLoads = 0;

  async serve(context: BrowserContext): Promise<void> {
    await context.route('**/*', (route) => this.handle(route));
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin !== FB) return route.abort();
    if (u.pathname === '/__send' && req.method() === 'POST') {
      const { key, text } = JSON.parse(req.postData() ?? '{}') as { key: string; text: string };
      const t = this.threads.find((x) => keyOf(x) === key);
      if (!t) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ show: null }) });
      this.sends.push({ key, text });
      t.messages = [...t.messages, { who: 'You', text, when: 'Just now' }];
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ show: this.mode === 'deliver' ? text : null, redraw: this.redrawAfterSend }) });
    }
    if (u.pathname === '/__close') {
      this.closes.push(u.searchParams.get('key') ?? '');
      return route.fulfill({ status: 204, body: '' });
    }
    if (u.pathname === '/__box') {
      const full = u.searchParams.get('full') === '1';
      if (full) this.earlierLoads++;
      const part = u.searchParams.get('part') === 'top' ? 'top' : 'bottom';
      if (u.searchParams.get('part') === 'top') this.topLoads++;
      if (u.searchParams.get('part') === 'bottom') this.bottomLoads++;
      const html = this.box(u.searchParams.get('key') ?? '', full, part);
      return route.fulfill({ status: html === null ? 404 : 200, contentType: 'text/html', body: html ?? '' });
    }
    if (u.pathname === '/') {
      this.homeLoads++;
      return route.fulfill({ status: 200, contentType: 'text/html', body: this.home() });
    }
    if (u.pathname === '/marketplace/inbox/' || u.pathname === '/marketplace/inbox') {
      this.inboxLoads++;
      return route.fulfill({ status: 200, contentType: 'text/html', body: this.inbox() });
    }
    if (/^\/[a-z0-9.]+\/?$/i.test(u.pathname)) {
      this.profileLoads++;
      return route.fulfill({ status: 200, contentType: 'text/html', body: fixturePage('<div role="main"><h1><span dir="auto">Profile</span></h1></div>') });
    }
    return route.fulfill({ status: 404, contentType: 'text/html', body: fixturePage('<h1>Not found</h1>') });
  }
}
