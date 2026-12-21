// TEST FIXTURE for the Facebook reply sender (task inb-2, D37): a small stateful fake of one account's Marketplace
// threads, served through Playwright routes. Synthetic buyers and listings, no real data. The composer follows the
// recorded dock (test/fixtures/facebook-fake/thread.html): a contenteditable [role=textbox] labelled
// "Write to <buyer> · <title>", where Enter sends. How a live composer sends, what a live bubble for our own fresh
// message looks like and whether a live thread re-renders it after a reload are UNVERIFIED against live Facebook.
//
// A send is a POST to /__send that the "server" records; what the page does next depends on the fixture's send mode:
//   deliver        the server keeps the message and the page shows it as our newest bubble
//   record_only    the server keeps the message but the page never shows it (a reload does)
//   wrong_text     the server keeps the message, the page shows a bubble with other text
//   ignore         nothing is kept, nothing is shown (the send never reached Facebook)
//   close_page     the server keeps the message, then the page is closed before any read-back
//   close_context  the server keeps the message, then the whole browser context is closed (a browser restart)
// Focus hooks change the page when the composer gets focus (or on the first input), to test identity re-checks.
import type { BrowserContext, Page, Route } from 'playwright';
import { page as fixturePage, threadPage, type MsgSpec, type ThreadSpec } from './pages.js';

export const FB = 'https://www.facebook.com';

export type SendMode = 'deliver' | 'record_only' | 'wrong_text' | 'ignore' | 'close_page' | 'close_context';
/**
 * switch: on focus the page moves to another thread (address, header, log and composer all change);
 * switch_on_input: the same, on the first input into the composer;
 * relabel_composer: on focus only the composer's label changes to another thread;
 * steal_focus: on focus, focus moves to another element.
 */
export type FocusHook = 'switch' | 'switch_on_input' | 'relabel_composer' | 'steal_focus';

export interface FakeThread {
  spec: ThreadSpec;
  /** Messages the fake server assigns a data-message-id to (ours included). */
  fbIds?: boolean;
  /** A draft already in the composer. */
  draft?: string;
  focusHook?: FocusHook;
  /** Extra HTML after the main region (a second open conversation, a dialog). */
  outside?: string;
}

export interface SendRecord {
  threadId: string;
  text: string;
}

const COMPOSER_SCRIPT = (cfg: { hook: FocusHook | null; other: { id: string; label: string } }) => `<script>(function(){
  var cfg = ${JSON.stringify(cfg).replace(/</g, '\\u003c')};
  var c = document.querySelector('[contenteditable="true"][role="textbox"]');
  if (!c) return;
  var SEP = ' \\u00b7 ';
  var switchThread = function () {
    history.pushState({}, '', '/messages/t/' + cfg.other.id + '/');
    var h = document.querySelector('[aria-label^="Conversation titled "]');
    var l = document.querySelector('[aria-label^="Messages in conversation titled "]');
    if (h) h.setAttribute('aria-label', 'Conversation titled ' + cfg.other.label);
    if (l) l.setAttribute('aria-label', 'Messages in conversation titled ' + cfg.other.label);
    c.setAttribute('aria-label', 'Write to ' + cfg.other.label);
  };
  if (cfg.hook === 'switch') c.addEventListener('focus', switchThread);
  if (cfg.hook === 'switch_on_input') { var once = false; c.addEventListener('input', function () { if (!once) { once = true; switchThread(); } }); }
  if (cfg.hook === 'relabel_composer') c.addEventListener('focus', function () { c.setAttribute('aria-label', 'Write to ' + cfg.other.label); });
  if (cfg.hook === 'steal_focus') c.addEventListener('focus', function () { var b = document.getElementById('elsewhere'); if (b) b.focus(); });
  c.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    var text = (c.textContent || '').replace(/\\u00a0/g, ' ').trim();
    if (!text) return;
    c.textContent = '';
    fetch('/__send', { method: 'POST', body: JSON.stringify({ path: location.pathname, text: text }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res.show) return;
        var log = document.querySelector('[aria-label^="Messages in conversation titled "]');
        var holder = document.createElement('div');
        if (res.fbId) holder.setAttribute('data-message-id', res.fbId);
        var b = document.createElement('div');
        b.setAttribute('role', 'button');
        b.setAttribute('aria-label', 'Enter, Message sent Just now by You: ' + res.show);
        var s = document.createElement('span');
        s.setAttribute('dir', 'auto');
        s.textContent = res.show;
        b.appendChild(s);
        holder.appendChild(b);
        log.appendChild(holder);
      })
      .catch(function () {});
  });
})();</script>`;

/** One account's fake Facebook: its threads (by thread id), the sends it received, and how it answers a send. */
export class FakeFacebook {
  readonly sends: SendRecord[] = [];
  mode: SendMode = 'deliver';
  /** Paths redirected in-page (a login or checkpoint page instead of the thread). */
  readonly redirects: Record<string, string> = {};
  /** Extra pages by path (an inbox page for the reader, a login page). */
  readonly pages: Record<string, string> = {};
  readonly outsideOrigins: string[] = [];
  private nextFbId = 9_000_000;

  constructor(readonly threads: Record<string, FakeThread>) {}

  /** The thread's page as it renders now (server-kept messages included). */
  render(threadId: string): string {
    const t = this.threads[threadId]!;
    const others = Object.keys(this.threads).filter((id) => id !== threadId);
    const otherId = others[0] ?? '7199999999999999';
    const otherSpec: Pick<ThreadSpec, 'buyer' | 'title' | 'headerBuyer' | 'headerTitle'> = others[0] ? this.threads[others[0]]!.spec : { buyer: 'Other Buyer', title: '2019 Ford Focus SE' };
    const otherLabel = `${otherSpec.headerBuyer ?? otherSpec.buyer} · ${otherSpec.headerTitle ?? otherSpec.title}`;
    const messages: MsgSpec[] = t.spec.messages;
    let html = threadPage({
      ...t.spec,
      messages,
      extra: `${t.spec.extra ?? ''}<button id="elsewhere" type="button">elsewhere</button>`,
      outside: `${t.spec.outside ?? ''}${t.outside ?? ''}${COMPOSER_SCRIPT({ hook: t.focusHook ?? null, other: { id: otherId, label: otherLabel } })}`,
    });
    if (t.draft !== undefined) {
      html = html.replace(/(<div contenteditable="true" role="textbox" aria-label="[^"]*">)(<\/div>)/, `$1${t.draft.replace(/</g, '&lt;')}$2`);
    }
    return html;
  }

  /** Serves this fake on `context`: every request is answered here; anything not facebook.com is aborted. */
  async serve(context: BrowserContext): Promise<void> {
    await context.route('**/*', (route) => this.handle(route, context));
  }

  private async handle(route: Route, context: BrowserContext): Promise<void> {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin !== FB) {
      this.outsideOrigins.push(u.origin);
      return route.abort();
    }
    if (u.pathname === '/__send' && req.method() === 'POST') return this.onSend(route, context, req.postData() ?? '');
    const to = this.redirects[u.pathname];
    // An in-page redirect, not a 302: Chromium follows a fulfilled 302 on the real network, bypassing this route.
    if (to) return route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><script>location.replace(${JSON.stringify(FB + to)})</script>` });
    const extra = this.pages[u.pathname];
    if (extra !== undefined) return route.fulfill({ status: 200, contentType: 'text/html', body: extra });
    const m = /^\/messages\/t\/(\d+)\/$/.exec(u.pathname);
    if (m && this.threads[m[1]!]) return route.fulfill({ status: 200, contentType: 'text/html', body: this.render(m[1]!) });
    return route.fulfill({ status: 404, contentType: 'text/html', body: fixturePage('<h1>Not found</h1>') });
  }

  private async onSend(route: Route, context: BrowserContext, body: string): Promise<void> {
    const { path, text } = JSON.parse(body) as { path: string; text: string };
    const id = /^\/messages\/t\/(\d+)\/$/.exec(path)?.[1];
    const thread = id ? this.threads[id] : undefined;
    if (!thread || this.mode === 'ignore') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ show: null }) });
    this.sends.push({ threadId: id!, text });
    const fbId = thread.fbIds ? `mid.${this.nextFbId++}` : undefined;
    thread.spec = { ...thread.spec, messages: [...thread.spec.messages, { who: 'You', text, when: 'Just now', ...(fbId ? { fbId } : {}) }] };
    const show = this.mode === 'deliver' ? text : this.mode === 'wrong_text' ? `${text} (edited)` : null;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ show, fbId: fbId ?? null }) });
    if (this.mode === 'close_page') for (const p of context.pages()) await p.close().catch(() => undefined);
    if (this.mode === 'close_context') await context.close().catch(() => undefined);
  }
}

/** The recorder's events on a page (keys, input and clicks; see pages.ts). */
export async function eventsOn(page: Page): Promise<Array<{ type: string; path: string }>> {
  return JSON.parse((await page.evaluate(() => sessionStorage.getItem('__events'))) ?? '[]');
}
