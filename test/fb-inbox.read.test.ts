// The D37 Facebook inbox reader (task inb-1): headless Chromium against routed fixture pages (every request is fulfilled
// here, nothing reaches the network). SIMULATED evidence only: every selector, path and phrase is UNVERIFIED against
// live Facebook until a supervised live run.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { chromium, errors, type Browser, type BrowserContext, type Page } from 'playwright';
import { InboxLayoutRecordSchema, InboxThreadSchema, type InboxThread } from '../src/shared/protocol.js';
import { PreconditionError, SessionLostError, type AdapterContext, type MarketplaceAdapter } from '../src/worker/adapters/types.js';
import {
  FacebookAccountRestrictedError,
  INBOX_PATH,
  InboxUnavailableError,
  messageIdFor,
  newestUnansweredBuyerMessage,
  dockThreadKey, inboxReadNotes, readFacebookInbox,
  readInbox,
  type InboxReadTiming,
} from '../src/worker/adapters/facebook_inbox_read.js';
import { checkpointPage, inboxPage, infoDialog, loginPage, page as fixturePage, restrictedPage, threadPage, type RowSpec, type ThreadSpec } from './fixtures/fb-inbox/pages.js';

const FB = 'https://www.facebook.com';
const FAST: InboxReadTiming = { capMs: 900, pollMs: 40, totalMs: 20_000, maxThreads: 25, navTimeoutMs: 5_000, clickTimeoutMs: 2_000 };
const T1 = '7100000000000001';
const T2 = '7100000000000002';
const ITEM_A = '1000000000001';
const ITEM_B = '1000000000002';

let browser: Browser;
const contexts: BrowserContext[] = [];

beforeAll(async () => {
  // No real network, ever: every host name fails to resolve, so only route-fulfilled requests can load.
  browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
});

afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser?.close();
});

interface Site {
  page: Page;
  outside: string[];
  events(): Promise<Array<{ type: string; row: string | null; part: string | null; path: string }>>;
}

/** A fresh context (its own cookies and storage, as an account's own profile) serving `routes` by path. */
async function site(routes: Record<string, string>, redirects: Record<string, string> = {}): Promise<Site> {
  const context = await browser.newContext();
  contexts.push(context);
  const outside: string[] = [];
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== FB) {
      outside.push(u.origin);
      return route.abort();
    }
    const to = redirects[u.pathname];
    // An in-page redirect, not a 302: Chromium follows a fulfilled 302 on the real network, bypassing this route.
    if (to) return route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><script>location.replace(${JSON.stringify(FB + to)})</script>` });
    const body = routes[u.pathname];
    return route.fulfill(body === undefined ? { status: 404, contentType: 'text/html', body: fixturePage('<h1>Not found</h1>') } : { status: 200, contentType: 'text/html', body });
  });
  const page = await context.newPage();
  return {
    page,
    outside,
    events: async () => JSON.parse((await page.evaluate(() => sessionStorage.getItem('__events'))) ?? '[]'),
  };
}

const threadPath = (id: string) => `/messages/t/${id}/`;

const ROW_A: RowSpec = { buyer: 'Buyer One', title: '2021 Honda Accord EX', opens: T1 };
const ROW_B: RowSpec = { buyer: 'Buyer Two', title: '2020 Toyota Camry SE', opens: T2 };
const THREAD_A: ThreadSpec = {
  buyer: 'Buyer One',
  title: '2021 Honda Accord EX',
  itemIds: [ITEM_A],
  // The fixture puts Facebook's opening line "Buyer One started this chat." first (the start of the history).
  messages: [
    { who: 'Buyer One' },
    { who: 'Buyer One', text: 'Hi, is this available?' },
    { who: 'You', text: 'Yes, it is.' },
    { who: 'Buyer One', text: 'Can I see it Saturday?' },
    { who: 'Buyer One', text: 'Morning works best.' },
  ],
};
const THREAD_B: ThreadSpec = {
  buyer: 'Buyer Two',
  title: '2020 Toyota Camry SE',
  itemIds: [ITEM_B],
  messages: [
    { who: 'Buyer Two', text: 'Is the price firm?' },
    { who: 'You', text: 'We can talk about it.' },
  ],
};

const twoThreads = () => ({
  [INBOX_PATH]: inboxPage([ROW_A, ROW_B]),
  [threadPath(T1)]: threadPage(THREAD_A),
  [threadPath(T2)]: threadPage(THREAD_B),
});

const ctxFor = (page: Page): AdapterContext => ({
  page,
  account: { account_id: 'acct_1', platform: 'facebook_marketplace', platform_base_url: FB, expected_handle: null },
  photoBytes: async () => Buffer.alloc(0),
});

describe('the contract', () => {
  it('the test browser cannot reach the real network (a request that no route answers fails to resolve)', async () => {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    await expect(page.goto(`${FB}/`, { timeout: 10_000 })).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
  });

  it('readInbox has the MarketplaceAdapter readInbox signature and returns InboxThread values', () => {
    expectTypeOf(readInbox).toEqualTypeOf<MarketplaceAdapter['readInbox']>();
    expectTypeOf<Awaited<ReturnType<typeof readFacebookInbox>>['threads']>().toEqualTypeOf<InboxThread[]>();
  });

  it('the module source never types, presses, fills or uses the keyboard', () => {
    const src = readFileSync(new URL('../src/worker/adapters/facebook_inbox_read.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const banned of ['keyboard', '.fill(', '.type(', '.press(', 'insertText', 'execCommand', 'dispatchEvent', '.tap(', 'setInputFiles', 'selectOption']) {
      expect(src.includes(banned), banned).toBe(false);
    }
  });
});

describe('reading threads', () => {
  it('lists threads with a stable id, buyer, listing id and title, and reads every message', async () => {
    const s = await site(twoThreads());
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.skipped).toEqual([]);
    expect(res.threads.map((t) => t.external_thread_id)).toEqual([`fb:${ITEM_A}:${T1}`, `fb:${ITEM_B}:${T2}`]);
    const [a, b] = res.threads;
    expect(a!.buyer_handle).toBe('Buyer One');
    expect(a!.external_listing_id).toBe(ITEM_A);
    expect(res.listing_titles).toEqual({ [`fb:${ITEM_A}:${T1}`]: '2021 Honda Accord EX', [`fb:${ITEM_B}:${T2}`]: '2020 Toyota Camry SE' });
    // Facebook's opening line and the empty bubble are left out; the rest in page order.
    expect(a!.messages.map((m) => [m.direction, m.body])).toEqual([
      ['IN', 'Hi, is this available?'],
      ['OUT', 'Yes, it is.'],
      ['IN', 'Can I see it Saturday?'],
      ['IN', 'Morning works best.'],
    ]);
    expect(b!.messages.map((m) => m.direction)).toEqual(['IN', 'OUT']);
    for (const t of res.threads) expect(InboxThreadSchema.parse(t)).toEqual(t);
    expect(s.outside).toEqual([]);
    expect(new URL(s.page.url()).pathname).toBe(threadPath(T2));
  });

  it('repeated reads give identical ids and messages (dedupe)', async () => {
    const s = await site(twoThreads());
    const first = await readFacebookInbox(s.page, FAST);
    const second = await readFacebookInbox(s.page, FAST);
    expect(second.threads).toEqual(first.threads);
    const ids = first.threads.flatMap((t) => t.messages.map((m) => m.external_message_id));
    expect(new Set(ids).size).toBe(ids.length);
    // A hashed id is the documented hash of thread id, direction, position and text.
    const tid = `fb:${ITEM_A}:${T1}`;
    expect(first.threads[0]!.messages[0]!.external_message_id).toBe(messageIdFor(tid, 'IN', 0, 'Hi, is this available?'));
  });

  it('uses Facebook ids when every message has one, and reports a message rendered twice once', async () => {
    const t: ThreadSpec = {
      ...THREAD_A,
      messages: [
        { who: 'Buyer One', text: 'Hi', fbId: 'mid.$abc1' },
        { who: 'Buyer One', text: 'Hi', fbId: 'mid.$abc1' },
        { who: 'Buyer One', text: 'Still there?', fbId: 'mid.$abc2', nested: true },
        { who: 'Buyer One', text: 'Still there?', fbId: 'mid.$abc3' },
      ],
    };
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage(t) });
    const [thread] = (await readFacebookInbox(s.page, FAST)).threads;
    expect(thread!.messages).toEqual([
      { external_message_id: 'fbm:mid.$abc1', direction: 'IN', body: 'Hi', sent_at: '8:31 PM' },
      { external_message_id: 'fbm:mid.$abc2', direction: 'IN', body: 'Still there?', sent_at: '8:31 PM' },
      { external_message_id: 'fbm:mid.$abc3', direction: 'IN', body: 'Still there?', sent_at: '8:31 PM' },
    ]);
  });

  it('without Facebook ids, keeps two equal texts apart and reports a nested duplicate once', async () => {
    const t: ThreadSpec = {
      ...THREAD_A,
      messages: [
        { who: 'Buyer One', text: 'Hi' },
        { who: 'Buyer One', text: 'Still there?', nested: true },
        { who: 'Buyer One', text: 'Still there?' },
      ],
    };
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage(t) });
    const [thread] = (await readFacebookInbox(s.page, FAST)).threads;
    const tid = `fb:${ITEM_A}:${T1}`;
    expect(thread!.messages).toEqual([
      { external_message_id: messageIdFor(tid, 'IN', 0, 'Hi'), direction: 'IN', body: 'Hi', sent_at: '8:31 PM' },
      { external_message_id: messageIdFor(tid, 'IN', 0, 'Still there?'), direction: 'IN', body: 'Still there?', sent_at: '8:31 PM' },
      { external_message_id: messageIdFor(tid, 'IN', 1, 'Still there?'), direction: 'IN', body: 'Still there?', sent_at: '8:31 PM' },
    ]);
  });

  it('a thread with Facebook ids on some messages and not on others is left out (an id must not depend on the wrapping)', async () => {
    const t: ThreadSpec = {
      ...THREAD_A,
      messages: [
        { who: 'Buyer One', text: 'Hi', fbId: 'mid.$abc1' },
        { who: 'You', text: 'Hello!' },
        { who: 'Buyer One', text: 'Still there?', fbId: 'mid.$abc3' },
      ],
    };
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A, ROW_B]), [threadPath(T1)]: threadPage(t), [threadPath(T2)]: threadPage(THREAD_B) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.skipped).toEqual(['message_id_mixed']);
    expect(res.threads.map((x) => x.external_thread_id)).toEqual([`fb:${ITEM_B}:${T2}`]);
  });

  it('two accounts in separate contexts never see each other’s threads', async () => {
    const a = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage(THREAD_A) });
    const b = await site({ [INBOX_PATH]: inboxPage([ROW_B]), [threadPath(T2)]: threadPage(THREAD_B) });
    const [ra, rb] = await Promise.all([readFacebookInbox(a.page, FAST), readFacebookInbox(b.page, FAST)]);
    expect(ra.threads.map((t) => t.buyer_handle)).toEqual(['Buyer One']);
    expect(rb.threads.map((t) => t.buyer_handle)).toEqual(['Buyer Two']);
    const idsA = new Set(ra.threads.flatMap((t) => [t.external_thread_id, ...t.messages.map((m) => m.external_message_id)]));
    expect(rb.threads.flatMap((t) => [t.external_thread_id, ...t.messages.map((m) => m.external_message_id)]).some((id) => idsA.has(id))).toBe(false);
    expect(Object.keys(ra.listing_titles)).toEqual([`fb:${ITEM_A}:${T1}`]);
  });

  it('readInbox(ctx) returns only the threads, and reads at most maxThreads rows', async () => {
    const s = await site(twoThreads());
    const threads = await readInbox(ctxFor(s.page));
    expect(threads.map((t) => t.external_thread_id)).toEqual([`fb:${ITEM_A}:${T1}`, `fb:${ITEM_B}:${T2}`]);
    const one = await readFacebookInbox(s.page, { ...FAST, maxThreads: 1 });
    expect(one.threads.map((t) => t.buyer_handle)).toEqual(['Buyer One']);
    expect(one.skipped).toEqual(['over_thread_limit']);
  });

  it('a buyer message equal to the opening line later in the thread is dropped, and only the first line anchors the start', async () => {
    const t: ThreadSpec = { ...THREAD_A, messages: [{ who: 'Buyer One', text: 'Hi' }, { who: 'Buyer One', text: 'Buyer One started this chat.' }] };
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage(t) });
    const [thread] = (await readFacebookInbox(s.page, FAST)).threads;
    expect(thread!.messages.map((m) => m.body)).toEqual(['Hi']);
    // The same lines with the start out of view: the later line is not the start of the thread.
    const p = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage({ ...t, partial: true }) });
    expect(await readFacebookInbox(p.page, FAST)).toEqual({ threads: [], listing_titles: {}, skipped: ['history_incomplete'] });
  });

  it('an empty inbox that stays empty for the whole window is no threads', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([]) });
    expect(await readFacebookInbox(s.page, FAST)).toEqual({ threads: [], listing_titles: {}, skipped: [] });
  });
});

describe('hashed message ids are handed out only when the start of the thread is rendered', () => {
  const tid = `fb:${ITEM_A}:${T1}`;
  const say = (who: 'Buyer One' | 'You', text: string) => ({ who, text });
  const idsOf = (r: Awaited<ReturnType<typeof readFacebookInbox>>) => r.threads.flatMap((t) => t.messages.map((m) => m.external_message_id));

  it('history shrinks: a new buyer message never gets an id an older message already had', async () => {
    const routes: Record<string, string> = { [INBOX_PATH]: inboxPage([ROW_A]) };
    const s = await site(routes);
    // Read 1: the whole thread, from its opening line.
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, messages: [say('Buyer One', 'Yes'), say('You', 'Sure')] });
    const r1 = await readFacebookInbox(s.page, FAST);
    expect(idsOf(r1)).toEqual([messageIdFor(tid, 'IN', 0, 'Yes'), messageIdFor(tid, 'OUT', 0, 'Sure')]);
    // Read 2: the old "Yes" has dropped out of view and the buyer sent a new "Yes". Counted from the visible messages it
    // would be IN position 0 again, the old message's id (ingest would drop it as a duplicate and never answer it).
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, partial: true, messages: [say('You', 'Sure'), say('Buyer One', 'Yes')] });
    const r2 = await readFacebookInbox(s.page, FAST);
    expect(r2).toEqual({ threads: [], listing_titles: {}, skipped: ['history_incomplete'] });
    // Read 3: the whole thread renders again. The old ids are unchanged; the new "Yes" has an id never used before.
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, messages: [say('Buyer One', 'Yes'), say('You', 'Sure'), say('Buyer One', 'Yes')] });
    const r3 = await readFacebookInbox(s.page, FAST);
    const ids3 = idsOf(r3);
    expect(ids3.slice(0, 2)).toEqual(idsOf(r1));
    expect(idsOf(r1)).not.toContain(ids3[2]);
    expect(newestUnansweredBuyerMessage(r3.threads[0]!)?.external_message_id).toBe(messageIdFor(tid, 'IN', 1, 'Yes'));
  });

  it('history shrinks from a partial first read: nothing is handed out, so no id can be reused', async () => {
    const routes: Record<string, string> = { [INBOX_PATH]: inboxPage([ROW_A]) };
    const s = await site(routes);
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, partial: true, messages: [say('Buyer One', 'Yes'), say('You', 'Sure')] });
    expect((await readFacebookInbox(s.page, FAST)).skipped).toEqual(['history_incomplete']);
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, partial: true, messages: [say('You', 'Sure'), say('Buyer One', 'Yes')] });
    expect(await readFacebookInbox(s.page, FAST)).toEqual({ threads: [], listing_titles: {}, skipped: ['history_incomplete'] });
  });

  it('history grows: an answered message is never re-identified as new', async () => {
    const routes: Record<string, string> = { [INBOX_PATH]: inboxPage([ROW_A]) };
    const s = await site(routes);
    // Read 1: only the newest "Yes" is in view. Counted from the visible messages it would be IN position 0, an id that
    // belongs to an older "Yes": it is not handed out, so no reply can be requested for it.
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, partial: true, messages: [say('Buyer One', 'Yes')] });
    expect(await readFacebookInbox(s.page, FAST)).toEqual({ threads: [], listing_titles: {}, skipped: ['history_incomplete'] });
    // Read 2: the whole thread renders, the earlier "Yes" included; the newest "Yes" is position 1.
    const full = [say('Buyer One', 'Yes'), say('You', 'Sure'), say('Buyer One', 'Yes')];
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, messages: full });
    const r2 = await readFacebookInbox(s.page, FAST);
    const answered = newestUnansweredBuyerMessage(r2.threads[0]!);
    expect(answered?.external_message_id).toBe(messageIdFor(tid, 'IN', 1, 'Yes'));
    // Read 3: we replied, and more history is rendered. The answered message keeps its id; nothing is unanswered.
    routes[threadPath(T1)] = threadPage({ ...THREAD_A, messages: [...full, say('You', 'Sure')] });
    const r3 = await readFacebookInbox(s.page, FAST);
    expect(idsOf(r3).slice(0, 3)).toEqual(idsOf(r2));
    expect(idsOf(r3)[3]).toBe(messageIdFor(tid, 'OUT', 1, 'Sure'));
    expect(newestUnansweredBuyerMessage(r3.threads[0]!)).toBeNull();
  });

  it('a thread without its start is read when every message carries Facebook’s own id', async () => {
    const t: ThreadSpec = {
      ...THREAD_A,
      partial: true,
      messages: [
        { who: 'You', text: 'Sure', fbId: 'mid.$a1' },
        { who: 'Buyer One', text: 'Yes', fbId: 'mid.$a2' },
      ],
    };
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage(t) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.skipped).toEqual([]);
    expect(idsOf(res)).toEqual(['fbm:mid.$a1', 'fbm:mid.$a2']);
    // One message without Facebook's id is enough to fail closed.
    const mixed = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage({ ...t, messages: [...t.messages, say('Buyer One', 'Hello?')] }) });
    expect((await readFacebookInbox(mixed.page, FAST)).skipped).toEqual(['history_incomplete']);
  });
});

describe('no typing, clicks only on rows', () => {
  it('records no key or input event, and every click is on an inbox row', async () => {
    const s = await site(twoThreads());
    const spies = (['press', 'type', 'down', 'up', 'insertText'] as const).map((m) => vi.spyOn(s.page.keyboard, m));
    const fill = vi.spyOn(s.page, 'fill');
    await readFacebookInbox(s.page, FAST);
    // sessionStorage survives the navigations inside the tab, so the last page holds every page's events.
    const events = await s.events();
    expect(events.filter((e) => e.type !== 'click')).toEqual([]);
    const clicks = events.filter((e) => e.type === 'click');
    expect(clicks.map((e) => [e.row, e.part, e.path])).toEqual([
      ['0', 'head', INBOX_PATH],
      ['1', 'head', INBOX_PATH],
    ]);
    for (const spy of [...spies, fill]) expect(spy).not.toHaveBeenCalled();
  });

  it('clicks the row’s first line, never the row’s own menu over the row’s centre (live menu placement UNVERIFIED)', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([{ ...ROW_A, menu: 'centre' }]), [threadPath(T1)]: threadPage(THREAD_A) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.skipped).toEqual([]);
    expect(res.threads.map((t) => t.external_thread_id)).toEqual([`fb:${ITEM_A}:${T1}`]);
    expect((await s.events()).map((e) => [e.type, e.row, e.part, e.path])).toEqual([['click', '0', 'head', INBOX_PATH]]);
  });

  it('a press that would land on anything but the first line (a menu over the whole row) is stopped before the page sees it', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([{ ...ROW_A, menu: 'cover' }]), [threadPath(T1)]: threadPage(THREAD_A) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads).toEqual([]);
    expect(res.skipped).toEqual(['thread_not_opened']);
    expect(await s.page.locator('[role="dialog"]').count()).toBe(0);
    expect(await s.events()).toEqual([]);
  });
});

describe('fail closed on thread identity', () => {
  it('a thread whose header does not match the row that opened it is skipped; the others are read', async () => {
    const wrong: ThreadSpec = { ...THREAD_A, headerBuyer: 'Someone Else', headerTitle: '2019 Ford Focus' };
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A, ROW_B]), [threadPath(T1)]: threadPage(wrong), [threadPath(T2)]: threadPage(THREAD_B) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads.map((t) => t.buyer_handle)).toEqual(['Buyer Two']);
    expect(res.skipped).toEqual(['identity_mismatch']);
  });

  it('a row whose own thread link names another thread than the address it opened is skipped', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([{ ...ROW_A, hrefThreadId: T2 }]), [threadPath(T1)]: threadPage(THREAD_A) });
    expect(await readFacebookInbox(s.page, FAST)).toEqual({ threads: [], listing_titles: {}, skipped: ['identity_mismatch'] });
  });

  it('two rows with the same buyer and title are both skipped', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A, { ...ROW_A, opens: T2 }, ROW_B]), [threadPath(T1)]: threadPage(THREAD_A), [threadPath(T2)]: threadPage(THREAD_B) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads.map((t) => t.buyer_handle)).toEqual(['Buyer Two']);
    expect(res.skipped).toEqual(['ambiguous_row', 'ambiguous_row']);
  });

  it('skips a thread with two listing ids, none, a stranger as author, a buyer named You, no listing title, or a click that opens no thread', async () => {
    const T3 = '7100000000000003';
    const T4 = '7100000000000004';
    const T5 = '7100000000000005';
    const rows: RowSpec[] = [
      ROW_A,
      ROW_B,
      { buyer: 'Buyer Three', title: '2018 Mazda 3', opens: T3 },
      { buyer: 'You', title: '2017 Kia Soul', opens: T4 },
      { buyer: 'Buyer Five', opens: T5 },
      { buyer: 'Buyer Six', title: '2016 Ford Fiesta', opens: '/marketplace/somewhere/' },
    ];
    const s = await site({
      [INBOX_PATH]: inboxPage(rows),
      [threadPath(T1)]: threadPage({ ...THREAD_A, itemIds: [ITEM_A, ITEM_B] }),
      [threadPath(T2)]: threadPage({ ...THREAD_B, itemIds: [] }),
      [threadPath(T3)]: threadPage({ buyer: 'Buyer Three', title: '2018 Mazda 3', messages: [{ who: 'Buyer Three', text: 'Hi' }, { who: 'Mallory', text: 'me too' }] }),
      [threadPath(T4)]: threadPage({ buyer: 'You', title: '2017 Kia Soul', messages: [{ who: 'You', text: 'Hi' }] }),
      '/marketplace/somewhere/': fixturePage('<div role="main"><span dir="auto">Somewhere else</span></div>'),
    });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads).toEqual([]);
    expect(res.skipped).toEqual(['ambiguous_listing', 'no_listing', 'unknown_author', 'ambiguous_buyer', 'no_listing', 'thread_not_opened']);
  });

  it('a thread page without its conversation header is skipped (unsupported thread layout)', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage({ ...THREAD_A, noHeader: true }) });
    expect((await readFacebookInbox(s.page, FAST)).skipped).toEqual(['thread_not_rendered']);
  });
});

describe('session stops and unsupported pages', () => {
  it('logged out (redirect to login, or a password field) stops with SessionLostError LOGGED_OUT', async () => {
    const r = await site({ '/login/': loginPage() }, { [INBOX_PATH]: '/login/' });
    await expect(readFacebookInbox(r.page, FAST)).rejects.toSatisfy((e) => e instanceof SessionLostError && e.state === 'LOGGED_OUT');
    const p = await site({ [INBOX_PATH]: loginPage() });
    await expect(readFacebookInbox(p.page, FAST)).rejects.toSatisfy((e) => e instanceof SessionLostError && e.state === 'LOGGED_OUT');
  });

  it('a checkpoint stops with SessionLostError CHALLENGED, also when it appears after a thread click', async () => {
    const c = await site({ '/checkpoint/': checkpointPage() }, { [INBOX_PATH]: '/checkpoint/' });
    await expect(readFacebookInbox(c.page, FAST)).rejects.toSatisfy((e) => e instanceof SessionLostError && e.state === 'CHALLENGED');
    const mid = await site({ [INBOX_PATH]: inboxPage([ROW_A]), '/checkpoint/': checkpointPage() }, { [threadPath(T1)]: '/checkpoint/' });
    await expect(readFacebookInbox(mid.page, FAST)).rejects.toSatisfy((e) => e instanceof SessionLostError && e.state === 'CHALLENGED');
  });

  it('a restriction stops with FacebookAccountRestrictedError, but a buyer quoting the words does not', async () => {
    const r = await site({ [INBOX_PATH]: restrictedPage() });
    const err = await readFacebookInbox(r.page, FAST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FacebookAccountRestrictedError);
    expect(err).toBeInstanceOf(PreconditionError);
    expect((err as Error).message).toBe('FACEBOOK_ACCOUNT_RESTRICTED');
    const quote: ThreadSpec = { ...THREAD_A, messages: [{ who: 'Buyer One', text: "You're temporarily blocked? Limit reached?" }] };
    const q = await site({ [INBOX_PATH]: inboxPage([{ ...ROW_A, preview: 'Limit reached' }]), [threadPath(T1)]: threadPage(quote) });
    expect((await readFacebookInbox(q.page, FAST)).threads).toHaveLength(1);
  });

  it('buyer-chosen text in the header name or a side conversation list is not a restriction (side list layout UNVERIFIED)', async () => {
    const buyer = 'Limit Reached';
    const title = '2019 Ford Focus';
    const sideList = [
      { buyer: 'Going Too Fast', preview: "You're temporarily blocked", threadId: T2 },
      { buyer, preview: 'Temporarily restricted?', threadId: T1 },
    ];
    const thread: ThreadSpec = { buyer, title, itemIds: [ITEM_A], sideList, messages: [{ who: buyer, text: 'Is it still for sale?' }] };
    const inbox = inboxPage([{ buyer, title, opens: T1, preview: 'Limit reached' }]);
    const s = await site({ [INBOX_PATH]: inbox, [threadPath(T1)]: threadPage(thread) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.skipped).toEqual([]);
    expect(res.threads.map((t) => [t.buyer_handle, t.messages.map((m) => m.body)])).toEqual([[buyer, ['Is it still for sale?']]]);
    // Facebook's own words outside those regions still stop the read, on the same page.
    const notice = '<div><span dir="auto">You can’t use this feature right now</span></div>';
    const r = await site({ [INBOX_PATH]: inbox, [threadPath(T1)]: threadPage({ ...thread, extra: notice }) });
    await expect(readFacebookInbox(r.page, FAST)).rejects.toBeInstanceOf(FacebookAccountRestrictedError);
  });

  it('a restriction notice in a dialog outside the main region stops the read, on the inbox and on a thread (live dialog layout UNVERIFIED)', async () => {
    const notice = '<div role="dialog"><span dir="auto">You can’t use this feature right now</span><div role="button"><span dir="auto">OK</span></div></div>';
    const onInbox = await site({ [INBOX_PATH]: inboxPage([ROW_A], { outside: notice }), [threadPath(T1)]: threadPage(THREAD_A) });
    await expect(readFacebookInbox(onInbox.page, FAST)).rejects.toBeInstanceOf(FacebookAccountRestrictedError);
    const onThread = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage({ ...THREAD_A, outside: notice }) });
    await expect(readFacebookInbox(onThread.page, FAST)).rejects.toBeInstanceOf(FacebookAccountRestrictedError);
    const alert = '<div role="alertdialog"><span dir="auto">Your account is restricted</span></div>';
    const onAlert = await site({ [INBOX_PATH]: inboxPage([ROW_A], { outside: alert }) });
    await expect(readFacebookInbox(onAlert.page, FAST)).rejects.toBeInstanceOf(FacebookAccountRestrictedError);
    // Buyer-chosen text in a dialog (a conversation row, a thread link) is not a restriction; the open dialog still stops.
    const chats =
      '<div role="dialog"><div role="button"><span dir="auto">Limit Reached · 2019 Ford Focus</span><span dir="auto">You’re temporarily blocked</span></div>' +
      '<a href="/messages/t/7100000000000009/"><span dir="auto">Going too fast</span></a></div>';
    const quoted = await site({ [INBOX_PATH]: inboxPage([ROW_A], { outside: chats }) });
    const err = await readFacebookInbox(quoted.page, FAST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InboxUnavailableError);
    expect((err as InboxUnavailableError).reason).toBe('dialog_open');
  });

  it('an unsupported layout fails closed: no main region, a Buying tab that does not switch, a dialog, a page that is not the inbox', async () => {
    const cases: Array<[Record<string, string>, Record<string, string>, string]> = [
      [{ [INBOX_PATH]: inboxPage([ROW_A], { noMain: true }) }, {}, 'layout_unsupported'],
      [{ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying', tabStuck: true }) }, {}, 'layout_unsupported'],
      [{ [INBOX_PATH]: inboxPage([ROW_A], { extra: '<div role="dialog"><span dir="auto">Blocked</span></div>' }) }, {}, 'dialog_open'],
      [{ '/marketplace/you/selling/': fixturePage('<div role="main"></div>') }, { [INBOX_PATH]: '/marketplace/you/selling/' }, 'wrong_page'],
    ];
    for (const [routes, redirects, reason] of cases) {
      const s = await site(routes, redirects);
      const err = await readFacebookInbox(s.page, FAST).catch((e: unknown) => e);
      expect(err, reason).toBeInstanceOf(InboxUnavailableError);
      expect((err as InboxUnavailableError).reason).toBe(reason);
      expect((err as Error).message).toBe(`FACEBOOK_INBOX_UNAVAILABLE:${reason}`);
    }
  });

  it('every read is bounded in time', async () => {
    const slow = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage({ ...THREAD_A, noHeader: true }) });
    const t0 = Date.now();
    await readFacebookInbox(slow.page, FAST);
    expect(Date.now() - t0).toBeLessThan(FAST.capMs * 2 + 3_000);
    const s = await site(twoThreads());
    const err = await readFacebookInbox(s.page, { ...FAST, totalMs: 1 }).catch((e: unknown) => e);
    expect((err as InboxUnavailableError).reason).toBe('read_time_exhausted');
  });
});

const clicksOf = async (s: Site) => (await s.events()).filter((e) => e.type === 'click').map((e) => e.part);
const layoutStop = async (s: Site) => {
  const err = await readFacebookInbox(s.page, FAST).catch((e: unknown) => e);
  expect(err, outcomeOf(err)).toBeInstanceOf(InboxUnavailableError);
  return err as InboxUnavailableError;
};

describe('layouts one ordinary click fixes (fix-inbox-layout-unsupported; live layouts UNVERIFIED)', () => {
  it('an inbox that opens on Buying: one click on the Selling tab, then the rows are read', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying' }), [threadPath(T1)]: threadPage(THREAD_A) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.skipped).toEqual([]);
    expect(res.threads.map((t) => t.buyer_handle)).toEqual(['Buyer One']);
    expect(await clicksOf(s)).toEqual(['tab', 'head']);
  });

  it('an inbox that opens on All: one click on the Selling tab, again after each reopening', async () => {
    const opts = { tab: 'All', tabs: ['All', 'Selling', 'Buying'] };
    const s = await site({ ...twoThreads(), [INBOX_PATH]: inboxPage([ROW_A, ROW_B], opts) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads).toHaveLength(2);
    expect(await clicksOf(s)).toEqual(['tab', 'head', 'tab', 'head']);
  });

  it('a Selling tab that does not switch is clicked once, then the read stops with a structural record', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying', tabStuck: true }) });
    const err = await layoutStop(s);
    expect(err.reason).toBe('layout_unsupported');
    expect(await clicksOf(s)).toEqual(['tab']);
    expect(err.layout).toMatchObject({
      v: 1,
      read_reason: 'layout_unsupported',
      path: '/marketplace/inbox/',
      selected_tab: 'Buying',
      tabs: [
        { label: 'Selling', selected: false, in_main: true },
        { label: 'Buying', selected: true, in_main: true },
      ],
      rows: 0,
      clicks: { selling_tab: 1, dialog_close: 0 },
      viewport: { width: 1280, height: 720 },
    });
    expect(err.layout!.landmarks).toMatchObject({ main: 1, tablist: 1 });
  });

  it('a dismissible info dialog is closed with its Close button, and nothing else in it is clicked', async () => {
    const tip = infoDialog({ label: 'Welcome to your Marketplace inbox', text: 'Tips for selling', close: true, buttons: ['Learn more'] });
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A], { outside: tip }), [threadPath(T1)]: threadPage(THREAD_A) });
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads.map((t) => t.buyer_handle)).toEqual(['Buyer One']);
    expect(await clicksOf(s)).toEqual(['close', 'head']);
  });

  it('an info dialog over an inbox on Buying: the dialog is closed first, then the Selling tab is selected', async () => {
    const tip = infoDialog({ text: 'New: see your offers here', close: true });
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying', outside: tip }), [threadPath(T1)]: threadPage(THREAD_A) });
    expect((await readFacebookInbox(s.page, FAST)).threads).toHaveLength(1);
    expect(await clicksOf(s)).toEqual(['close', 'tab', 'head']);
  });

  it('a dialog that stays after Close is clicked at most twice, then the read stops with dialog_open', async () => {
    const tip = infoDialog({ text: 'Tips for selling', close: true, closeStays: true });
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A], { outside: tip }) });
    const err = await layoutStop(s);
    expect(err.reason).toBe('dialog_open');
    expect(await clicksOf(s)).toEqual(['close', 'close']);
    expect(err.layout).toMatchObject({ clicks: { selling_tab: 0, dialog_close: 2 }, dialogs: [{ label: '', alert: false, close_button: true }] });
  });

  it('identity, code, PIN, alert, form and close-less dialogs are never clicked: the read stops with dialog_open', async () => {
    const dialogs = [
      infoDialog({ label: 'Confirm it’s you', text: 'We noticed unusual activity', close: true }),
      infoDialog({ text: 'Enter your PIN to restore your chat history', close: true, input: true }),
      infoDialog({ text: 'Enter the code we sent you', close: true }),
      infoDialog({ text: 'Tips for selling', close: true, input: true }),
      infoDialog({ text: 'Tips for selling', close: true, alert: true }),
      infoDialog({ text: 'Tips for selling', buttons: ['OK'] }),
      infoDialog({ text: 'Tips for selling', close: true, buttons: ['One', 'Two', 'Three'] }),
      infoDialog({ text: 'Please verify your account', close: true }),
    ];
    for (const d of dialogs) {
      const s = await site({ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying', outside: d }) });
      const err = await layoutStop(s);
      expect(err.reason, d).toBe('dialog_open');
      expect(await clicksOf(s), d).toEqual([]);
    }
  });

  it('login, checkpoint and restriction pages still stop the read, whatever the tab or dialog, and nothing is clicked', async () => {
    const restricted = infoDialog({ text: 'You’re temporarily blocked', close: true });
    const r = await site({ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying', outside: restricted }) });
    await expect(readFacebookInbox(r.page, FAST)).rejects.toBeInstanceOf(FacebookAccountRestrictedError);
    expect(await clicksOf(r)).toEqual([]);
    const password = '<div role="dialog"><input type="password"><div role="button" aria-label="Close" data-part="close"></div></div>';
    const l = await site({ [INBOX_PATH]: inboxPage([ROW_A], { tab: 'Buying', outside: password }) });
    const lost = await readFacebookInbox(l.page, FAST).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(SessionLostError);
    expect((lost as SessionLostError).state).toBe('LOGGED_OUT');
    expect(await clicksOf(l)).toEqual([]);
    const c = await site({ '/checkpoint/1501092823525282/': checkpointPage() }, { [INBOX_PATH]: '/checkpoint/1501092823525282/' });
    const challenged = await readFacebookInbox(c.page, FAST).catch((e: unknown) => e);
    expect((challenged as SessionLostError).state).toBe('CHALLENGED');
    const g = await site({ '/login/': loginPage() }, { [INBOX_PATH]: '/login/' });
    expect(((await readFacebookInbox(g.page, FAST).catch((e: unknown) => e)) as SessionLostError).state).toBe('LOGGED_OUT');
  });

  it('the structural record never carries a buyer name, message text or page text', async () => {
    const named = infoDialog({ label: 'Message from Buyer One about 2021 Honda Accord EX', text: 'Hi, is this available? Call 555-0100' });
    const cases = [
      inboxPage([ROW_A, ROW_B], { outside: named }),
      inboxPage([ROW_A, ROW_B], { noMain: true }),
      inboxPage([{ ...ROW_A, buyer: 'Selling' }], { tab: 'Buying', tabStuck: true, tabs: ['Selling', 'Buying', 'Buyer One'] }),
    ];
    for (const html of cases) {
      const s = await site({ [INBOX_PATH]: html });
      const err = await layoutStop(s);
      expect(err.layout, err.reason).toBeDefined();
      expect(InboxLayoutRecordSchema.parse(err.layout)).toEqual(err.layout);
      const json = JSON.stringify(err.layout);
      for (const secret of ['Buyer', 'One', 'Two', 'Honda', 'Toyota', 'available', '555', 'Hi,', 'Marketplace inbox']) expect(json, secret).not.toContain(secret);
      expect(err.message).toBe(`FACEBOOK_INBOX_UNAVAILABLE:${err.reason}`);
    }
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A, ROW_B], { outside: named }) });
    const err = await layoutStop(s);
    expect(err.layout).toMatchObject({ read_reason: 'dialog_open', rows: 2, dialogs: [{ label: 'message from * about *', alert: false, close_button: false }] });
  });

  it('a page that is not the inbox carries its masked path in the record', async () => {
    const s = await site({ '/marketplace/you/selling/123456789/': fixturePage('<div role="main"></div>') }, { [INBOX_PATH]: '/marketplace/you/selling/123456789/' });
    const err = await layoutStop(s);
    expect(err.reason).toBe('wrong_page');
    expect(err.layout).toMatchObject({ read_reason: 'wrong_page', path: '/marketplace/you/selling/:n/', landmarks: { main: 1 } });
  });

  it('a list that never renders and a page error carry a record only for layout reasons', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([], { tab: 'Selling', extra: '' }) });
    expect((await readFacebookInbox(s.page, FAST)).threads).toEqual([]);
    const slow = await site(twoThreads());
    const err = await readFacebookInbox(slow.page, { ...FAST, totalMs: 1 }).catch((e: unknown) => e);
    expect((err as InboxUnavailableError).reason).toBe('read_time_exhausted');
    expect((err as InboxUnavailableError).layout).toBeUndefined();
  });
});

/** What a read gave, for an assertion message: an error's class and message, or a result's skip codes and threads. */
function outcomeOf(v: unknown): string {
  if (v instanceof Error) return `${v.constructor.name}: ${v.message}`;
  return `resolved: ${JSON.stringify(v)}`;
}

describe('every in-page call is bounded by the read time', () => {
  const TIGHT: InboxReadTiming = { ...FAST, totalMs: 1_200 };
  const never = () => new Promise<never>(() => undefined);
  const listAnswer = {
    path: INBOX_PATH,
    block: null,
    restricted: false,
    dialog: false,
    main: true,
    tab: 'selling',
    rows: [{ buyer: ROW_A.buyer, title: ROW_A.title, hrefId: null }],
  };
  const element = {
    asElement() {
      return this;
    },
    click: async () => undefined,
    dispose: async () => undefined,
  };
  /** A Page stand-in whose in-page calls answer per snapshot mode; the reader uses nothing else of Page here. */
  const stub = (evaluate: (mode: string) => Promise<unknown>, evaluateHandle: () => Promise<unknown>, goto: () => Promise<unknown> = async () => null) =>
    ({ goto, isClosed: () => false, evaluate: (expr: string) => evaluate(/"mode":"(\w+)"/.exec(expr)![1]!), evaluateHandle }) as unknown as Page;

  const cases: Array<[string, Page]> = [
    ['the inbox list snapshot hangs', stub(never, never)],
    ['picking the row hangs', stub(async () => listAnswer, never)],
    ['the thread snapshot hangs', stub(async (mode) => (mode === 'list' ? listAnswer : never()), async () => element)],
  ];
  for (const [name, page] of cases) {
    it(`${name}: the read ends with read_time_exhausted`, async () => {
      const t0 = Date.now();
      const err = await readFacebookInbox(page, TIGHT).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InboxUnavailableError);
      expect((err as InboxUnavailableError).reason).toBe('read_time_exhausted');
      expect(Date.now() - t0).toBeLessThan(TIGHT.totalMs + 1_500);
    });
  }

  // The time runs out at the worst moment: while the reader waits between two calls, or while a call is being started
  // (this thread is held, as on a busy machine). A call that fails or answers after that must still be handled.
  const SHORT: InboxReadTiming = { ...FAST, totalMs: 250 };
  const holdUntil = (until: number) => {
    while (Date.now() < until) {
      // held
    }
  };
  const failLater = () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('late page failure')), 30));
  /** The read's outcome and every rejection nobody handled while it ran and shortly after. */
  async function watch(run: () => Promise<unknown>): Promise<{ result: unknown; unhandled: unknown[] }> {
    const unhandled: unknown[] = [];
    const seen = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', seen);
    try {
      const result = await run().catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 200));
      return { result, unhandled };
    } finally {
      process.off('unhandledRejection', seen);
    }
  }

  it('once the time is spent, the next page call is never started', async () => {
    let t0 = 0;
    const started: boolean[] = [];
    const page = stub(async () => {
      const spent = Date.now() >= t0 + SHORT.totalMs;
      started.push(spent);
      if (spent) return failLater();
      setTimeout(() => holdUntil(t0 + SHORT.totalMs + 30), 0); // the time runs out before the next poll
      return { ...listAnswer, rows: [] };
    }, never);
    t0 = Date.now();
    const { result, unhandled } = await watch(() => readFacebookInbox(page, SHORT));
    expect((result as InboxUnavailableError).reason).toBe('read_time_exhausted');
    expect(started).toEqual([false]);
    expect(unhandled).toEqual([]);
  });

  for (const which of ['the navigation', 'the list snapshot'] as const) {
    it(`${which} outlasts the time while it starts and fails later: the failure is handled, the read ends with read_time_exhausted`, async () => {
      let t0 = 0;
      const late = () => {
        holdUntil(t0 + SHORT.totalMs + 30);
        return failLater();
      };
      const page = which === 'the navigation' ? stub(async () => listAnswer, never, late) : stub(late, never);
      t0 = Date.now();
      const { result, unhandled } = await watch(() => readFacebookInbox(page, SHORT));
      expect((result as InboxUnavailableError).reason).toBe('read_time_exhausted');
      expect(unhandled).toEqual([]);
    });
  }

  it('a row handle that arrives after the time ran out is released', async () => {
    let t0 = 0;
    const dispose = vi.fn(async () => undefined);
    const lateRow = { ...element, dispose };
    const page = stub(
      async () => listAnswer,
      () => {
        holdUntil(t0 + SHORT.totalMs + 30);
        return new Promise((resolve) => setTimeout(() => resolve(lateRow), 30));
      },
    );
    t0 = Date.now();
    const { result, unhandled } = await watch(() => readFacebookInbox(page, SHORT));
    expect((result as InboxUnavailableError).reason).toBe('read_time_exhausted');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  // The click's own call can fail while the click did land: Playwright ends a click with one more in-page call on the
  // page it clicked, and when the thread page has already taken the renderer and keeps it busy, that call waits until
  // the click's timeout (a TimeoutError, seen on loaded Linux CI after about 2 s of a 5 s read). The thread may be open,
  // so a failed click is never taken as "thread not opened" before the page has been read.
  const threadAnswer = (path: string) => ({
    path,
    block: null,
    restricted: false,
    dialog: false,
    heads: 1,
    others: 0,
    logs: 1,
    boxed: true,
    itemIds: [ITEM_A],
    bubbles: [
      { who: ROW_A.buyer, when: '8:31 PM', text: `${ROW_A.buyer} started this chat.`, fbId: null },
      { who: ROW_A.buyer, when: '8:31 PM', text: 'Hi', fbId: null },
    ],
    unreadable: 0,
  });
  const clickFails = (err: () => Error, ms = 30) => ({
    ...element,
    click: () => new Promise<never>((_, reject) => setTimeout(() => reject(err()), ms)),
  });
  const playwrightTimeout = () => new errors.TimeoutError('locator.click: Timeout 2000ms exceeded.');

  it('the click times out because the opened thread keeps the renderer busy: the read ends with read_time_exhausted, never a skip', async () => {
    const page = stub(async (mode) => (mode === 'list' ? listAnswer : never()), async () => clickFails(playwrightTimeout));
    const t0 = Date.now();
    const { result, unhandled } = await watch(() => readFacebookInbox(page, TIGHT));
    expect(result, outcomeOf(result)).toBeInstanceOf(InboxUnavailableError);
    expect((result as InboxUnavailableError).reason).toBe('read_time_exhausted');
    expect(Date.now() - t0).toBeLessThan(TIGHT.totalMs + 1_500);
    expect(unhandled).toEqual([]);
  });

  it('the click times out but the thread did open and answers: the thread is read (no second click)', async () => {
    const click = vi.fn(() => new Promise<never>((_, reject) => setTimeout(() => reject(playwrightTimeout()), 30)));
    const page = stub(async (mode) => (mode === 'list' ? listAnswer : threadAnswer(`/messages/t/${T1}/`)), async () => ({ ...element, click }));
    const res = await readFacebookInbox(page, TIGHT);
    expect(res.skipped).toEqual([]);
    expect(res.threads.map((t) => [t.external_thread_id, t.messages.map((m) => m.body)])).toEqual([[`fb:${ITEM_A}:${T1}`, ['Hi']]]);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('the click times out and the page still shows the inbox with no chat box: the row is skipped as thread_not_opened', async () => {
    const page = stub(async (mode) => (mode === 'list' ? listAnswer : { ...threadAnswer(INBOX_PATH), heads: 0, logs: 0, boxed: false, itemIds: [], bubbles: [] }), async () => clickFails(playwrightTimeout));
    const res = await readFacebookInbox(page, TIGHT);
    expect(res).toEqual({ threads: [], listing_titles: {}, skipped: ['thread_not_opened'] });
    expect(inboxReadNotes(res).not_opened).toEqual([{ path_shape: '/marketplace/inbox/', dialog: false, heads: 0, others: 0, logs: 0, row_has_thread_link: false, boxed: false, box_thread_links: 0, head_link: 'none', click_line: 0 }]);
  });

  it('seen live 2026-12-04: the thread opens as a chat box on the inbox page (the address stays, no thread link): read, named by listing and buyer', async () => {
    const click = vi.fn(async () => undefined);
    const page = stub(async (mode) => (mode === 'list' ? listAnswer : threadAnswer(INBOX_PATH)), async () => ({ ...element, click }));
    const res = await readFacebookInbox(page, TIGHT);
    expect(res.skipped).toEqual([]);
    expect(res.threads).toHaveLength(1);
    const [t] = res.threads;
    expect(t!.external_thread_id).toBe(`fb:${ITEM_A}:${dockThreadKey(t!.buyer_handle)}`);
    expect(t!.external_thread_id).toMatch(/^fb:\d{5,30}:b[0-9a-f]{32}$/);
    expect(t!.messages.map((m) => m.body)).toEqual(['Hi']);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('the page closes during the click (Target closed): the read ends with page_error, never a result', async () => {
    let closed = false;
    const page = stub(
      async () => listAnswer,
      async () =>
        clickFails(() => {
          closed = true;
          return new Error('locator.click: Target page, context or browser has been closed');
        }),
    );
    (page as unknown as { isClosed: () => boolean }).isClosed = () => closed;
    const err = await readFacebookInbox(page, TIGHT).catch((e: unknown) => e);
    expect(err, outcomeOf(err)).toBeInstanceOf(InboxUnavailableError);
    expect((err as InboxUnavailableError).reason).toBe('page_error');
  });

  it('the page closes while the row is picked (Target closed): the read ends with page_error, not row_moved', async () => {
    let closed = false;
    const page = stub(
      async () => listAnswer,
      async () => {
        closed = true;
        throw new Error('elementHandle.evaluateHandle: Target page, context or browser has been closed');
      },
    );
    (page as unknown as { isClosed: () => boolean }).isClosed = () => closed;
    const err = await readFacebookInbox(page, TIGHT).catch((e: unknown) => e);
    expect(err, outcomeOf(err)).toBeInstanceOf(InboxUnavailableError);
    expect((err as InboxUnavailableError).reason).toBe('page_error');
  });

  it('the page closes during the last poll of a thread: the read ends with page_error, never a result', async () => {
    let closed = false;
    const page = stub(
      async (mode) => {
        if (mode === 'list') return listAnswer;
        // The thread answers only after its window (capMs) is over, so no poll follows; the page closed meanwhile.
        await new Promise((r) => setTimeout(r, FAST.capMs + 100));
        closed = true;
        return threadAnswer(INBOX_PATH);
      },
      async () => element,
    );
    (page as unknown as { isClosed: () => boolean }).isClosed = () => closed;
    const err = await readFacebookInbox(page, { ...FAST, totalMs: 5_000 }).catch((e: unknown) => e);
    expect(err, outcomeOf(err)).toBeInstanceOf(InboxUnavailableError);
    expect((err as InboxUnavailableError).reason).toBe('page_error');
  });

  it('a real thread page whose renderer is busy ends with read_time_exhausted long before the renderer answers', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A]), [threadPath(T1)]: threadPage({ ...THREAD_A, busyMs: 20_000 }) });
    const t0 = Date.now();
    const err = await readFacebookInbox(s.page, { ...FAST, totalMs: 5_000 }).catch((e: unknown) => e);
    const took = Date.now() - t0;
    await s.page.context().close(); // stops the busy renderer
    // Anything but the typed stop is printed, so a failure under load shows what the reader gave instead.
    expect(err, outcomeOf(err)).toBeInstanceOf(InboxUnavailableError);
    expect((err as InboxUnavailableError).reason, outcomeOf(err)).toBe('read_time_exhausted');
    expect(took).toBeLessThan(12_000);
  }, 30_000);
});

describe('the listing title and price shown on the thread (ai-8; live layout UNVERIFIED, shaped after the recorded dock)', () => {
  const ESCALADE = '2023 Cadillac Escalade ESV Sport Platinum';
  const T3 = '7100000000000003';
  const ITEM_C = '1000000000003';
  const ownRow: RowSpec = { buyer: 'Buyer Three', title: ESCALADE, opens: T3 };
  const own = (extra: Partial<ThreadSpec>): ThreadSpec => ({
    buyer: 'Buyer Three',
    title: ESCALADE,
    itemIds: [ITEM_C],
    messages: [{ who: 'Buyer Three', text: 'Is this still available?' }],
    ...extra,
  });
  const read = async (thread: ThreadSpec) => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A, ownRow]), [threadPath(T1)]: threadPage(THREAD_A), [threadPath(T3)]: threadPage(thread) });
    return readInbox(ctxFor(s.page));
  };

  it('readInbox(ctx) sends each thread with its listing title, and the price when the line beside the header shows it', async () => {
    const s = await site({ [INBOX_PATH]: inboxPage([ROW_A, ownRow]), [threadPath(T1)]: threadPage(THREAD_A), [threadPath(T3)]: threadPage(own({ price: '$70,312' })) });
    const threads = await readInbox(ctxFor(s.page));
    expect(threads.map((t) => [t.external_thread_id, t.listing_title, t.listing_price_cents])).toEqual([
      [`fb:${ITEM_A}:${T1}`, '2021 Honda Accord EX', undefined],
      [`fb:${ITEM_C}:${T3}`, ESCALADE, 7_031_200],
    ]);
    expect(threads[0]).not.toHaveProperty('listing_price_cents');
    for (const t of threads) expect(InboxThreadSchema.parse(t)).toEqual(t);
    // readFacebookInbox keeps its threads exactly as before; the price is reported beside them.
    const res = await readFacebookInbox(s.page, FAST);
    expect(res.threads.every((t) => !('listing_title' in t) && !('listing_price_cents' in t))).toBe(true);
    expect(res.listing_prices).toEqual({ [`fb:${ITEM_C}:${T3}`]: 7_031_200 });
    expect(s.outside).toEqual([]);
  });

  it('cents are read, and a price line that is not exactly "$<amount> - <title>" gives no price', async () => {
    expect((await read(own({ price: '$1,250.50' })))[1]!.listing_price_cents).toBe(125_050);
    for (const extra of [
      { price: 'Free' },
      { price: '$70,31' },
      { price: '$0' },
      { price: '70312' },
      { priceLines: [`$70,312 - 2022 Cadillac Escalade`] }, // another title
      { priceLines: [`$70,312 · ${ESCALADE}`] },
      { priceLines: [`$70,312 - ${ESCALADE}`, `$65,000 - ${ESCALADE}`] }, // two different prices
      { price: '$9,999,999,999' }, // over the contract's limit
    ]) {
      const [, t] = await read(own(extra));
      expect(t!.listing_title, JSON.stringify(extra)).toBe(ESCALADE);
      expect(t, JSON.stringify(extra)).not.toHaveProperty('listing_price_cents');
    }
  });

  it('a buyer writing a price line in the thread is never the listing price; only the thread box counts', async () => {
    const [, quoted] = await read(own({ messages: [{ who: 'Buyer Three', text: `$1 - ${ESCALADE}` }] }));
    expect(quoted).not.toHaveProperty('listing_price_cents');
    expect(quoted!.messages.map((m) => m.body)).toEqual([`$1 - ${ESCALADE}`]);
    // A line outside the thread's own box (elsewhere on the page) does not count; the same line twice is one price.
    const [, outside] = await read(own({ price: '$70,312', extra: `<div><span dir="auto">$65,000 - ${ESCALADE}</span></div>` }));
    expect(outside!.listing_price_cents).toBe(7_031_200);
    const [, twice] = await read(own({ priceLines: [`$70,312 - ${ESCALADE}`, `$70,312 - ${ESCALADE}`] }));
    expect(twice!.listing_price_cents).toBe(7_031_200);
  });
});

describe('newest unanswered buyer message', () => {
  const m = (direction: 'IN' | 'OUT', body: string) => ({ external_message_id: `${direction}:${body}`, direction, body, sent_at: null });
  const t = (messages: InboxThread['messages']): InboxThread => ({ external_thread_id: 'fb:1:2', external_listing_id: '1', buyer_handle: 'B', messages });

  it('is the last buyer message after our last reply, or null when we spoke last', () => {
    expect(newestUnansweredBuyerMessage(t([m('IN', 'a'), m('OUT', 'b'), m('IN', 'c'), m('IN', 'd')]))?.body).toBe('d');
    expect(newestUnansweredBuyerMessage(t([m('IN', 'a'), m('IN', 'b'), m('OUT', 'c')]))).toBeNull();
    expect(newestUnansweredBuyerMessage(t([m('OUT', 'a'), m('IN', 'b')]))?.body).toBe('b');
    expect(newestUnansweredBuyerMessage(t([m('IN', 'a')]))?.body).toBe('a');
    expect(newestUnansweredBuyerMessage(t([]))).toBeNull();
  });

  it('is right on threads read from the page', async () => {
    const s = await site(twoThreads());
    const [a, b] = (await readFacebookInbox(s.page, FAST)).threads;
    expect(newestUnansweredBuyerMessage(a!)?.body).toBe('Morning works best.');
    expect(newestUnansweredBuyerMessage(b!)).toBeNull();
  });
});
