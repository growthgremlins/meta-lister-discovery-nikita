// TEST FIXTURE (task fbw-1): one signed-in person's own Marketplace inbox, threads, selling list and item pages on the
// fake Facebook server, so the Store-UI adapter's inbox, reply and retire paths can run end to end in the worker's
// headed browser. Synthetic buyers and listings, no real data.
//
// The pages reuse the inb-1/inb-2 fixture markup (test/fixtures/fb-inbox/pages.ts: the inbox rows, the conversation
// header, the message log and the composer) and the ret-1 item page (test/fixtures/fb-retire/item-active.html: the
// "Mark as sold" button, its confirm dialog and the sold state). Every selector, path and phrase is the fixtures'
// assumption and UNVERIFIED against live Facebook.
//
// Each person has their own market (FakeFacebook.accounts, keyed by FakeUser.id); a session only ever sees its own
// person's threads and listings, so a job that reaches another account's pages would find nothing of this one's.
//
// INJECTED TEST BEHAVIOUR, not Facebook's: Enter in the composer POSTs /__fake/send, the confirm in the "Mark as sold"
// dialog POSTs /__fake/mark-sold. The server keeps every send and every mark-sold it accepts.
//   sendMode  'deliver'  the message is kept and the answer lets the page show it
//             'hold'     the message is kept at once, the answer is held until releaseHeld() (the page shows nothing
//                        meanwhile: a worker that stops now cannot have seen its reply land)
//   retireMode 'ok'      the listing is marked sold and the page shows the sold state
//              'cut'     the request is counted (confirmPosts), the answer starts and its connection is destroyed:
//                        nothing is marked sold, and the browser cannot resend it
//   A listing's offList leaves it off the selling list (as on a later page of a paged list), and its itemUnclear
//   renders its item page without the "Mark as sold" / "Sold" bar, so the page cannot tell its state.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { inboxPage, page as inboxShell, threadPage, type MsgSpec } from '../fb-inbox/pages.js';

export interface FakeAccountThread {
  /** The thread's address id: /messages/t/<urlId>/. */
  readonly urlId: string;
  /** The listing the thread is about (the header's /marketplace/item/<id>/ link). */
  readonly itemId: string;
  readonly buyer: string;
  readonly title: string;
  /** Without the opening line ("<buyer> started this chat.", added by the page). Our own are who: 'You'. */
  messages: MsgSpec[];
}

export interface FakeAccountListing {
  readonly id: string;
  readonly title: string;
  readonly make: string;
  readonly model: string;
  readonly price: number;
  readonly mileage: number;
  readonly description: string;
  sold: boolean;
  /** Not on the selling list the fake serves (a later page of a paged list). INJECTED TEST BEHAVIOUR. */
  readonly offList?: boolean;
  /** The item page renders without its sold/active bar: the page cannot tell the state. INJECTED TEST BEHAVIOUR. */
  readonly itemUnclear?: boolean;
}

export interface FakeAccountMarket {
  readonly threads: FakeAccountThread[];
  readonly listings: FakeAccountListing[];
  /** Every send the server accepted, in order (text kept: synthetic test text only). */
  readonly sends: { urlId: string; text: string }[];
  /** Ids marked sold, in order. */
  readonly markSold: string[];
  /** POST /__fake/mark-sold requests received, answered or cut. */
  confirmPosts: number;
  sendMode: 'deliver' | 'hold';
  retireMode: 'ok' | 'cut';
  /** Answers every held send. */
  releaseHeld(): void;
}

/** The held send answers of each market (kept off the market object so a test cannot reach them by accident). */
const HELD = new WeakMap<FakeAccountMarket, (() => void)[]>();

export function newAccountMarket(init: { threads?: FakeAccountThread[]; listings?: FakeAccountListing[] } = {}): FakeAccountMarket {
  const held: (() => void)[] = [];
  const m: FakeAccountMarket = {
    threads: init.threads ?? [],
    listings: init.listings ?? [],
    sends: [],
    markSold: [],
    confirmPosts: 0,
    sendMode: 'deliver',
    retireMode: 'ok',
    releaseHeld() {
      for (const release of held.splice(0)) release();
    },
  };
  HELD.set(m, held);
  return m;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (n: number) => `$${n.toLocaleString('en-US')}`;

// Enter sends (as the recorded dock); the bubble follows the inb-2 fixture's composer. INJECTED TEST BEHAVIOUR.
const COMPOSER = `<script>(function(){
  var c = document.querySelector('[contenteditable="true"][role="textbox"]');
  if (!c) return;
  c.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    var text = (c.textContent || '').replace(/\\u00a0/g, ' ').trim();
    if (!text) return;
    fetch('/__fake/send', { method: 'POST', body: JSON.stringify({ path: location.pathname, text: text }) })
      .then(function (r) { if (r.status !== 204) throw new Error('not kept'); })
      .then(function () {
        c.textContent = '';
        var log = document.querySelector('[aria-label^="Messages in conversation titled "]');
        var holder = document.createElement('div');
        var b = document.createElement('div');
        b.setAttribute('role', 'button');
        b.setAttribute('aria-label', 'Enter, Message sent Just now by You: ' + text);
        var s = document.createElement('span');
        s.setAttribute('dir', 'auto');
        s.textContent = text;
        b.appendChild(s);
        holder.appendChild(b);
        log.appendChild(holder);
      })
      .catch(function () {});
  });
})();</script>`;

// The ret-1 item page's behaviour: "Mark as sold" opens a confirm dialog, its confirm POSTs the effect, a kept effect
// closes the dialog and shows the sold state. A cut request leaves the dialog open. INJECTED TEST BEHAVIOUR.
const ITEM_SCRIPT = (id: string) => `<script>(function(){
  var id = ${JSON.stringify(id)};
  var keyOf = function (t) { var b = t && t.closest ? t.closest('[data-k]') : null; return b ? b.getAttribute('data-k') : 'page'; };
  document.addEventListener('click', function (e) {
    var k = keyOf(e.target);
    if (k === 'mark_sold') {
      var d = document.createElement('div');
      d.setAttribute('role', 'dialog');
      d.setAttribute('aria-label', 'Mark as sold?');
      d.innerHTML = '<h2>Mark as sold?</h2><div role="button" tabindex="0" aria-label="Cancel" data-k="cancel">Cancel</div>' +
        '<div role="button" tabindex="0" aria-label="Mark as sold" data-k="confirm_sold">Mark as sold</div>';
      document.body.appendChild(d);
    } else if (k === 'cancel') e.target.closest('[role=dialog]').remove();
    else if (k === 'confirm_sold') {
      var dlg = e.target.closest('[role=dialog]');
      fetch('/__fake/mark-sold', { method: 'POST', body: id }).then(function (r) {
        if (r.status !== 204) return;
        setTimeout(function () {
          dlg.remove();
          document.getElementById('b').innerHTML = '<span dir="auto">Sold</span><div role="button" tabindex="0" aria-label="Mark as available" data-k="mark_available">Mark as available</div>';
        }, 200);
      }).catch(function () {});
    }
  });
})();</script>`;

function itemHtml(l: FakeAccountListing): string {
  const bar = l.itemUnclear
    ? ''
    : l.sold
      ? '<span dir="auto">Sold</span><div role="button" tabindex="0" aria-label="Mark as available" data-k="mark_available">Mark as available</div>'
      : '<div role="button" tabindex="0" aria-label="Mark as sold" data-k="mark_sold">Mark as sold</div><div role="button" tabindex="0" aria-label="More options" data-k="more">...</div>';
  return (
    `<!doctype html><html><head><meta charset=utf-8><title>Item</title></head><body><div role="main" id="m"><h1 dir="auto">${esc(l.title)}</h1>` +
    `<span dir="auto">${usd(l.price)}</span><span dir="auto">Driven ${l.mileage.toLocaleString('en-US')} miles</span>` +
    `<span dir="auto">Make</span><span dir="auto">${esc(l.make)}</span><span dir="auto">Model</span><span dir="auto">${esc(l.model)}</span>` +
    `<span dir="auto">Seller&#39;s description</span><span dir="auto">${esc(l.description)}</span><div id="b">${bar}</div></div>${ITEM_SCRIPT(l.id)}</body></html>`
  );
}

function sellingHtml(ls: readonly FakeAccountListing[]): string {
  const cards = ls
    .filter((l) => !l.sold && !l.offList)
    .map((l) => `<div><a href="/marketplace/item/${l.id}/"><span dir="auto">${esc(l.title)}</span><span dir="auto">${usd(l.price)}</span></a></div>`)
    .join('');
  return `<!doctype html><html><head><meta charset=utf-8><title>Selling</title></head><body><div role="main">${cards || '<div><span dir="auto">No listings</span></div>'}</div></body></html>`;
}

const html = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
};
const noContent = (res: ServerResponse) => {
  res.writeHead(204, { 'cache-control': 'no-store' });
  res.end();
};

/**
 * Answers one request of a signed-in session from that person's market. Returns false for a path this module does not
 * serve (the server then answers as before).
 */
export async function handleAccountMarket(req: IncomingMessage, res: ServerResponse, path: string, m: FakeAccountMarket, readBody: (req: IncomingMessage) => Promise<string>): Promise<boolean> {
  if (req.method === 'POST' && path === '/__fake/send') {
    let urlId = '';
    let text = '';
    try {
      const b = JSON.parse(await readBody(req)) as { path?: unknown; text?: unknown };
      urlId = /^\/messages\/t\/(\d+)\/$/.exec(typeof b.path === 'string' ? b.path : '')?.[1] ?? '';
      if (typeof b.text === 'string') text = b.text;
    } catch {
      // an unparseable body is refused below
    }
    const t = m.threads.find((x) => x.urlId === urlId);
    if (!t || !text) {
      html(res, 400, 'refused');
      return true;
    }
    m.sends.push({ urlId, text });
    t.messages.push({ who: 'You', text, when: 'Just now' });
    if (m.sendMode === 'hold') {
      await new Promise<void>((resolve) => (HELD.get(m) ?? []).push(resolve));
      if (res.destroyed || res.writableEnded) return true;
    }
    noContent(res);
    return true;
  }
  if (req.method === 'POST' && path === '/__fake/mark-sold') {
    m.confirmPosts++;
    const id = (await readBody(req)).trim();
    if (m.retireMode === 'cut') {
      // Cut AFTER the answer has started: a connection closed before any answer byte on a reused keep-alive socket is
      // resent by Chromium itself (observed: two POSTs for one click), which would make the browser, not the worker,
      // retry. Headers plus a short, incomplete body, then the socket goes: the page sees no 204 and shows nothing.
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '64', 'cache-control': 'no-store' });
      res.write('x', () => req.socket.destroy());
      return true;
    }
    const l = m.listings.find((x) => x.id === id);
    if (!l || l.sold) {
      html(res, 400, 'refused');
      return true;
    }
    l.sold = true;
    m.markSold.push(id);
    noContent(res);
    return true;
  }
  if (req.method !== 'GET') return false;
  if (path === '/marketplace/inbox/' || path === '/marketplace/inbox') {
    html(res, 200, inboxPage(m.threads.map((t) => ({ buyer: t.buyer, title: t.title, opens: t.urlId, preview: t.messages.at(-1)?.text ?? '' }))));
    return true;
  }
  const thread = /^\/messages\/t\/(\d+)\/$/.exec(path);
  if (thread) {
    const t = m.threads.find((x) => x.urlId === thread[1]);
    html(res, t ? 200 : 404, t ? threadPage({ buyer: t.buyer, title: t.title, itemIds: [t.itemId], messages: t.messages, outside: COMPOSER }) : inboxShell('<h1>Not found</h1>'));
    return true;
  }
  if (path.startsWith('/marketplace/you/selling')) {
    html(res, 200, sellingHtml(m.listings));
    return true;
  }
  const item = /^\/marketplace\/item\/(\d+)\/?$/.exec(path);
  if (item) {
    const l = m.listings.find((x) => x.id === item[1]);
    html(res, 200, l ? itemHtml(l) : '<!doctype html><html><body><div role="main"><span dir="auto">This listing is no longer available</span></div></body></html>');
    return true;
  }
  return false;
}
