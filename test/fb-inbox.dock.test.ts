// The real Marketplace inbox as seen live on 2026-12-04: a row opens its thread as a chat box on the inbox page and
// nothing names the thread's address. Headless Chromium against test/fixtures/fb-inbox/dock.ts (every request is
// answered there). The reader names such a thread by its listing and buyer; the sender opens it from its row again.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { ActionDefiniteFailureError } from '../src/worker/extension/bridge.js';
import { dockThreadKey, readFacebookInbox, type InboxReadTiming } from '../src/worker/adapters/facebook_inbox_read.js';
import { findFacebookReply, sendFacebookReply, type ReplyTiming } from '../src/worker/adapters/facebook_inbox_reply.js';
import type { ThreadSpec } from './fixtures/fb-inbox/pages.js';
import { FakeDockFacebook, keyOf } from './fixtures/fb-inbox/dock.js';

const FAST: ReplyTiming = { capMs: 1_500, pollMs: 40, totalMs: 20_000, navTimeoutMs: 5_000, actionTimeoutMs: 2_000, readBackMs: 1_500 };
const READ_FAST: InboxReadTiming = { capMs: 1_500, pollMs: 40, totalMs: 20_000, maxThreads: 25, navTimeoutMs: 5_000, clickTimeoutMs: 2_000 };
const ITEM_A = '1000000000001';
const ITEM_B = '1000000000002';
const ITEM_C = '1000000000003';
const REPLY = 'Yes, it is available. When would you like to come by?';

const tundra = (): ThreadSpec => ({ buyer: 'Buyer One', title: '2026 Toyota Tundra Limited', itemIds: [ITEM_A], messages: [{ who: 'Buyer One', text: 'Is this still available?' }] });
const camry = (): ThreadSpec => ({ buyer: 'Buyer Two', title: '2020 Toyota Camry SE', itemIds: [ITEM_B], messages: [{ who: 'Buyer Two', text: 'Is the price firm?' }] });
/** The first buyer again, about another listing. */
const bz = (): ThreadSpec => ({ buyer: 'Buyer One', title: '2026 Toyota bZ XLE', itemIds: [ITEM_C], messages: [{ who: 'Buyer One', text: 'What about this one?' }] });
const idOf = (t: ThreadSpec) => `fb:${t.itemIds![0]}:${dockThreadKey(t.buyer)}`;

let browser: Browser;
const contexts: BrowserContext[] = [];
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser?.close();
});
async function open(fb: FakeDockFacebook): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  await fb.serve(context);
  return context.newPage();
}
async function refusal(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ActionDefiniteFailureError);
  return (err as Error).message.replace(/^DEFINITE_FAILURE: /, '');
}

describe('reading the inbox whose rows open chat boxes', () => {
  it('reads every thread, named by its listing and buyer, and the address never leaves the inbox', async () => {
    const fb = new FakeDockFacebook([tundra(), camry(), bz()]);
    fb.extraRows = ['Marketplace', 'A row with no listing'];
    const page = await open(fb);
    const res = await readFacebookInbox(page, READ_FAST);
    expect(res.skipped).toEqual(['no_listing', 'no_listing']);
    expect(res.threads.map((t) => [t.external_thread_id, t.external_listing_id, t.buyer_handle, t.messages.map((m) => `${m.direction}:${m.body}`)])).toEqual([
      [idOf(tundra()), ITEM_A, 'Buyer One', ['IN:Is this still available?']],
      [idOf(camry()), ITEM_B, 'Buyer Two', ['IN:Is the price firm?']],
      [idOf(bz()), ITEM_C, 'Buyer One', ['IN:What about this one?']],
    ]);
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
    // The same read again gives the same ids: a message is never taken for a new one.
    const again = await readFacebookInbox(page, READ_FAST);
    expect(again.threads.map((t) => t.messages.map((m) => m.external_message_id))).toEqual(res.threads.map((t) => t.messages.map((m) => m.external_message_id)));
  });
});

describe('the listing card in the chat of a buyer (#374, live 2026-12-08: read as a buyer message)', () => {
  it('its label "One rich content attachment attached" is left out, so the own newest message of the buyer stays the latest', async () => {
    const CARD = 'One rich content attachment attached';
    const t: ThreadSpec = {
      buyer: 'Buyer One',
      title: '2026 Toyota Tundra Limited',
      itemIds: [ITEM_A],
      messages: [
        { who: 'Buyer One', text: 'Hi, is this available?' },
        { who: 'Buyer One', text: CARD },
        { who: 'Buyer One', text: 'Can I see it Saturday?' },
        { who: 'Buyer One', text: CARD },
      ],
    };
    const page = await open(new FakeDockFacebook([t]));
    const res = await readFacebookInbox(page, READ_FAST);
    expect(res.threads.map((x) => x.messages.map((m) => `${m.direction}:${m.body}`))).toEqual([['IN:Hi, is this available?', 'IN:Can I see it Saturday?']]);
  });
});

describe('a row whose lines link to a profile (#374, live 2026-12-08: one row opened a profile on every read)', () => {
  it('is opened from its first line that is not inside a link: the thread is read and the address never leaves the inbox', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.profileLinks.set(0, 'head');
    const page = await open(fb);
    const res = await readFacebookInbox(page, READ_FAST);
    expect(res.skipped).toEqual([]);
    expect(res.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
    expect(fb.profileLoads).toBe(0);
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
  });

  it('with every line inside the link is left out as row_links_away, never clicked; the other rows are read', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.profileLinks.set(0, 'all');
    const page = await open(fb);
    const res = await readFacebookInbox(page, READ_FAST);
    expect(res.skipped).toEqual(['row_links_away']);
    expect(res.threads.map((t) => t.external_thread_id)).toEqual([idOf(camry())]);
    expect(fb.profileLoads).toBe(0);
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
  });

  it('a reply to that thread is sent from the same safe line, into its own box only', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.profileLinks.set(0, 'head');
    const page = await open(fb);
    expect((await sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST })).outcome).toBe('sent');
    expect(fb.sends).toEqual([{ key: keyOf(tundra()), text: REPLY }]);
    expect(fb.profileLoads).toBe(0);
  });
});

describe('the Messenger chats panel left open over the inbox', () => {
  it('is closed with one click beside it and the inbox is read', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.chatsPanelOpen = true;
    const page = await open(fb);
    const res = await readFacebookInbox(page, READ_FAST);
    expect(res.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
  });
});

describe('the Messenger chats panel in the page but not shown', () => {
  it('does not count as an open dialog: the inbox is read and a reply is sent', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.chatsPanelHidden = true;
    const page = await open(fb);
    expect((await readFacebookInbox(page, READ_FAST)).threads).toHaveLength(2);
    expect((await sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST })).outcome).toBe('sent');
    expect(await page.locator('#chats').count()).toBe(1);
  });
});

describe('the Notifications panel', () => {
  it('in the page but not shown does not count as an open dialog (seen live 2026-12-04): the inbox is read and a reply is sent', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.notifications = 'hidden';
    const page = await open(fb);
    expect((await readFacebookInbox(page, READ_FAST)).threads).toHaveLength(2);
    expect((await sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST })).outcome).toBe('sent');
  });
  it('on screen still stops the read', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.notifications = 'open';
    const page = await open(fb);
    await expect(readFacebookInbox(page, READ_FAST)).rejects.toThrow(/dialog_open/);
  });
  // #506, live 2026-12-13: the held panel's "login from a new device" notification links to /login_alerts/start/.
  it('held with a login-alert notification does not count as an open dialog: the inbox is read and a reply is sent (#506)', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.notifications = 'hidden';
    fb.notificationLink = 'https://www.facebook.com/login_alerts/start/?notif_t=login_alerts_new_device&ref=notif';
    const page = await open(fb);
    expect((await readFacebookInbox(page, READ_FAST)).threads).toHaveLength(2);
    expect((await sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST })).outcome).toBe('sent');
  });
  it('on screen with a login-alert notification still stops the read (#506)', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.notifications = 'open';
    fb.notificationLink = 'https://www.facebook.com/login_alerts/start/?notif_t=login_alerts_new_device&ref=notif';
    const page = await open(fb);
    await expect(readFacebookInbox(page, READ_FAST)).rejects.toThrow(/dialog_open/);
  });
});

describe('replying in a chat box', () => {
  it('opens the thread from its row, sends once into that box only (another box is open beside it), and the reader gives the reply the same id', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    const page = await open(fb);
    const read = await readFacebookInbox(page, READ_FAST); // leaves both chat boxes open, as a real read does
    const anchor = read.threads[0]!.messages.at(-1)!.external_message_id;
    const sent = await sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST });
    expect(sent.outcome).toBe('sent');
    expect(fb.sends).toEqual([{ key: keyOf(tundra()), text: REPLY }]);
    const after = await readFacebookInbox(page, READ_FAST);
    const mine = after.threads.find((t) => t.external_thread_id === idOf(tundra()))!.messages.at(-1)!;
    expect([mine.direction, mine.body]).toEqual(['OUT', REPLY]);
    expect(sent.outcome === 'sent' && sent.external_message_id).toBe(mine.external_message_id);
    expect(after.threads.find((t) => t.external_thread_id === idOf(camry()))!.messages.map((m) => m.body)).toEqual(['Is the price firm?']);
    expect(await findFacebookReply(page, idOf(tundra()), anchor, REPLY, { timing: FAST })).toEqual({ state: 'present', external_message_id: mine.external_message_id });
    expect(await findFacebookReply(page, idOf(camry()), null, REPLY, { timing: FAST })).toEqual({ state: 'absent' });
    // The same reply again is refused: nothing is sent twice.
    expect(await refusal(sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST }))).toBe('REPLY_ALREADY_PRESENT');
    expect(fb.sends).toHaveLength(1);
  });

  it('one buyer, two listings: the reply goes to the listing the thread id names', async () => {
    const fb = new FakeDockFacebook([tundra(), bz()]);
    const page = await open(fb);
    expect((await sendFacebookReply(page, idOf(bz()), REPLY, { timing: FAST })).outcome).toBe('sent');
    expect(fb.sends).toEqual([{ key: keyOf(bz()), text: REPLY }]);
  });

  it('a thread whose row is gone, or whose listing no row of that buyer shows, is refused and nothing is sent', async () => {
    const fb = new FakeDockFacebook([camry(), bz()]);
    const page = await open(fb);
    expect(await refusal(sendFacebookReply(page, `fb:${ITEM_A}:${dockThreadKey('Nobody Here')}`, REPLY, { timing: FAST }))).toBe('REPLY_ROW_NOT_FOUND');
    expect(await refusal(sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST }))).toBe('REPLY_LISTING_MISMATCH');
    expect(fb.sends).toEqual([]);
    expect(await findFacebookReply(page, idOf(tundra()), null, REPLY, { timing: FAST })).toEqual({ state: 'unknown', observed: 'listing_mismatch' });
  });

  it('a send the box never shows is UNKNOWN, and a later read settles it as present', async () => {
    const fb = new FakeDockFacebook([tundra()]);
    fb.mode = 'record_only';
    const page = await open(fb);
    expect(await sendFacebookReply(page, idOf(tundra()), REPLY, { timing: FAST })).toEqual({ outcome: 'unknown', observed: 'reply_not_seen' });
    expect((await findFacebookReply(page, idOf(tundra()), null, REPLY, { timing: FAST })).state).toBe('present');
    expect(fb.sends).toHaveLength(1);
  });
});
