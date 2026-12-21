// The inbox through the Messenger pop-up (owner 2026-12-04: "lets stop using the page. lets only use popup").
// Headless Chromium against test/fixtures/fb-inbox/dock.ts, whose home page has the panel to the structure the pop-up
// probe recorded live on 2026-12-05. NOT seen live: what a click on a Marketplace row opens; the fixture assumes the
// chat box the inbox page opens. The switch is read when the reader's module loads, so it is set before the import.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { ThreadSpec } from './fixtures/fb-inbox/pages.js';
import { FakeDockFacebook, FB, keyOf } from './fixtures/fb-inbox/dock.js';
import { memoryChatMemory } from '../src/worker/adapters/facebook_chat_memory.js';

process.env['META_LISTER_INBOX_VIA'] = 'popup';
const reader = await import('../src/worker/adapters/facebook_inbox_read.js');
const sender = await import('../src/worker/adapters/facebook_inbox_reply.js');

const READ_FAST = { capMs: 2_500, pollMs: 40, totalMs: 30_000, maxThreads: 25, navTimeoutMs: 5_000, clickTimeoutMs: 2_000 };
const FAST = { capMs: 2_500, pollMs: 40, totalMs: 30_000, navTimeoutMs: 5_000, actionTimeoutMs: 2_000, readBackMs: 1_500 };
const ITEM_A = '1000000000001';
const ITEM_B = '1000000000002';
const tundra = (): ThreadSpec => ({ buyer: 'Buyer One', title: '2026 Toyota Tundra Limited', itemIds: [ITEM_A], messages: [{ who: 'Buyer One', text: 'Is this still available?' }] });
const camry = (): ThreadSpec => ({ buyer: 'Buyer Two', title: '2020 Toyota Camry SE', itemIds: [ITEM_B], messages: [{ who: 'Buyer Two', text: 'Is the price firm?' }] });
const idOf = (t: ThreadSpec) => `fb:${t.itemIds![0]}:${reader.dockThreadKey(t.buyer)}`;

let browser: Browser;
const contexts: BrowserContext[] = [];
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  await browser?.close();
});
async function open(fb: FakeDockFacebook): Promise<{ page: Page; urls: string[] }> {
  const context = await browser.newContext();
  contexts.push(context);
  await fb.serve(context);
  const page = await context.newPage();
  const urls: string[] = [];
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) urls.push(new URL(f.url()).pathname);
  });
  return { page, urls };
}

describe('the inbox through the Messenger pop-up', () => {
  it('is on', () => {
    expect(reader.INBOX_VIA).toBe('popup');
  });

  it('reads every Marketplace conversation with one load of the home page and none of the inbox page; the ids are the page reader’s', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    const { page, urls } = await open(fb);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual([]);
    expect(r.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
    expect(r.threads[0]!.messages.map((m) => m.body)).toEqual(['Is this still available?']);
    expect(fb.homeLoads).toBe(1);
    expect(urls.filter((u) => u.startsWith('/marketplace'))).toEqual([]);
  }, 60_000);

  it('loads nothing at all when the tab is already on Facebook', async () => {
    const fb = new FakeDockFacebook([tundra()]);
    const { page } = await open(fb);
    await page.goto(`${FB}/`);
    const before = fb.homeLoads;
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.threads).toHaveLength(1);
    expect(fb.homeLoads).toBe(before);
  }, 60_000);

  // Issue #356 (D87): the inbox tab is parked on /marketplace/inbox/. A read or a reply there goes through the pop-up
  // on that page and loads nothing, so the tab stays on its messaging surface (it used to go to Facebook's home).
  it('reads on the inbox page through the pop-up and loads nothing, so the tab stays there', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.inboxHeader = true;
    const { page, urls } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual([]);
    expect(r.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
    expect([fb.homeLoads, fb.inboxLoads, urls.length]).toEqual([0, 1, 1]);
  }, 60_000);

  it('sends a reply on the inbox page through the pop-up and loads nothing, so the tab stays there', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.inboxHeader = true;
    const { page, urls } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const out = await sender.sendFacebookReply(page, idOf(camry()), 'Yes, it is. When can you come by?', { timing: FAST });
    expect(out).toMatchObject({ outcome: 'sent' });
    expect(fb.sends).toEqual([{ key: keyOf(camry()), text: 'Yes, it is. When can you come by?' }]);
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
    expect([fb.homeLoads, fb.inboxLoads, urls.length]).toEqual([0, 1, 1]);
  }, 60_000);

  // #374, live 2026-12-08 22:13Z (Pilot Dealer): the reply was sent in 57 s, then the buyer's next two messages raised no
  // unread count, because the reply's chat box stayed open on the inbox tab (Facebook shows a new message in an open box
  // as read). They waited for the 10-minute read. The sender closes the box with its own Close button, as the read does.
  it('closes the chat box after the reply, as the read does after each chat', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.inboxHeader = true;
    fb.closeButton = true;
    const { page } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const closed: boolean[] = [];
    const out = await sender.sendFacebookReply(page, idOf(camry()), 'Yes, it is. When can you come by?', { timing: FAST, onClosed: (c) => closed.push(c) });
    expect(out).toMatchObject({ outcome: 'sent' });
    expect(fb.sends).toEqual([{ key: keyOf(camry()), text: 'Yes, it is. When can you come by?' }]);
    expect(fb.closes).toEqual([keyOf(camry())]);
    expect(closed).toEqual([true]);
    expect(await page.locator('[data-key]').count()).toBe(0);
  }, 60_000);

  it('closes the chat box after a check for the reply, and after a refused send', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.inboxHeader = true;
    fb.closeButton = true;
    const { page } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const text = 'Yes, it is. When can you come by?';
    expect(await sender.findFacebookReply(page, idOf(camry()), null, text, { timing: FAST })).toEqual({ state: 'absent' });
    expect(fb.closes).toEqual([keyOf(camry())]);
    expect(await sender.sendFacebookReply(page, idOf(camry()), text, { timing: FAST })).toMatchObject({ outcome: 'sent' });
    await expect(sender.sendFacebookReply(page, idOf(camry()), text, { timing: FAST })).rejects.toThrow('REPLY_ALREADY_PRESENT');
    expect(fb.sends).toHaveLength(1);
    expect(fb.closes).toEqual([keyOf(camry()), keyOf(camry()), keyOf(camry())]);
    expect(await page.locator('[data-key]').count()).toBe(0);
  }, 60_000);

  describe('a long chat whose box draws only its start or its newest messages (#374, live 2026-12-08)', () => {
    const talk = (n: number) => Array.from({ length: n }, (_, i) => ({ who: i % 2 === 0 ? 'Buyer One' : 'You', text: `message ${i + 1}` }));
    /** The same chat read where it fits in the box: the ids a read from its start gives, by text (texts distinct). */
    async function idsInFull(messages: ThreadSpec['messages']): Promise<Map<string, string>> {
      const fb = new FakeDockFacebook([{ ...tundra(), messages }]);
      const { page } = await open(fb);
      const r = await reader.readFacebookInbox(page, READ_FAST);
      return new Map(r.threads[0]!.messages.map((m) => [m.body, m.external_message_id]));
    }

    it('is read in full by joining its start to its newest messages, and remembered', async () => {
      const fb = new FakeDockFacebook([{ ...tundra(), messages: talk(8) }, camry()]);
      fb.virtualWindow = 6;
      const { page } = await open(fb);
      const memory = memoryChatMemory();
      const r = await reader.readFacebookInbox(page, READ_FAST, memory);
      expect(r.skipped).toEqual([]);
      const t = r.threads.find((x) => x.external_thread_id === idOf(tundra()))!;
      expect(t.messages.map((m) => m.body)).toEqual(talk(8).map((m) => m.text));
      const full = await idsInFull(talk(8));
      expect(t.messages.map((m) => m.external_message_id)).toEqual(talk(8).map((m) => full.get(m.text)));
      expect(memory.get(idOf(tundra()))!.map((m) => m.id)).toEqual(t.messages.map((m) => m.external_message_id));
      expect(reader.inboxReadNotes(r).long).toMatchObject({ joined: 1, full: 1 });
      expect(fb.topLoads).toBe(1);
    }, 60_000);

    it('later reads only its newest messages, placed onto what the box remembers, with the ids a full read gives', async () => {
      const spec = { ...tundra(), messages: talk(8) };
      const fb = new FakeDockFacebook([spec]);
      fb.virtualWindow = 6;
      const { page } = await open(fb);
      const memory = memoryChatMemory();
      await reader.readFacebookInbox(page, READ_FAST, memory);
      spec.messages.push({ who: 'Buyer One', text: 'message 9' }, { who: 'Buyer One', text: 'message 1' });
      const topLoads = fb.topLoads;
      const r = await reader.readFacebookInbox(page, READ_FAST, memory);
      expect(r.skipped).toEqual([]);
      const t = r.threads[0]!;
      expect(t.messages.map((m) => m.body)).toEqual(['message 5', 'message 6', 'message 7', 'message 8', 'message 9', 'message 1']);
      // The ids a read from the start gives the same 10 messages; "message 1" a second time counts the first one.
      const f = new FakeDockFacebook([{ ...tundra(), messages: spec.messages }]);
      const fullIds = (await reader.readFacebookInbox((await open(f)).page, READ_FAST)).threads[0]!.messages.map((m) => m.external_message_id);
      expect(t.messages.map((m) => m.external_message_id)).toEqual(fullIds.slice(4));
      expect(fullIds[9]).not.toBe(fullIds[0]);
      expect(reader.inboxReadNotes(r).long).toMatchObject({ placed: 1 });
      expect(fb.topLoads).toBe(topLoads); // the log was never moved up
      expect(memory.get(idOf(tundra()))).toHaveLength(10);
    }, 60_000);

    it('is left out when its start and its newest messages share nothing, never read short from its start', async () => {
      // Live 22:12Z: the start of such a chat was read as the whole chat; the buyer's two newest messages were missed.
      const fb = new FakeDockFacebook([{ ...tundra(), messages: talk(14) }]);
      fb.virtualWindow = 6;
      const { page } = await open(fb);
      const memory = memoryChatMemory();
      const r = await reader.readFacebookInbox(page, READ_FAST, memory);
      expect(r.threads).toEqual([]);
      expect(r.skipped).toEqual(['history_incomplete']);
      expect(memory.get(idOf(tundra()))).toBeNull();
    }, 60_000);

    // Live 2026-12-08 22:12Z: the reply sender judged such a chat from its start and its read-back missed the reply.
    it('is answered at its bottom with the box memory: checked, sent, read back and found, the log never moved up', async () => {
      const spec = { ...tundra(), messages: talk(8) };
      const fb = new FakeDockFacebook([spec, camry()]);
      fb.virtualWindow = 6;
      fb.inboxHeader = true;
      fb.closeButton = true;
      const { page } = await open(fb);
      await page.goto(`${FB}/marketplace/inbox/`);
      const memory = memoryChatMemory();
      await reader.readFacebookInbox(page, READ_FAST, memory);
      spec.messages.push({ who: 'Buyer One', text: 'message 9' });
      const r = await reader.readFacebookInbox(page, READ_FAST, memory);
      const newest = r.threads.find((x) => x.external_thread_id === idOf(tundra()))!.messages.at(-1)!;
      expect(newest).toMatchObject({ direction: 'IN', body: 'message 9' });
      const topLoads = fb.topLoads;
      const text = 'Tuesday works. Would 10:00 AM or 1:00 PM work?';
      expect(await sender.findFacebookReply(page, idOf(tundra()), newest.external_message_id, text, { timing: FAST, memory })).toEqual({ state: 'absent' });
      const out = await sender.sendFacebookReply(page, idOf(tundra()), text, { timing: { ...FAST, readBackMs: 6_000 }, memory });
      expect(out).toEqual({ outcome: 'sent', external_message_id: expect.any(String) });
      expect(fb.sends).toEqual([{ key: keyOf(tundra()), text }]);
      expect(await sender.findFacebookReply(page, idOf(tundra()), newest.external_message_id, text, { timing: FAST, memory })).toMatchObject({ state: 'present' });
      expect(fb.topLoads).toBe(topLoads);
      // The id the sender reports is the one the next read stores for that message.
      const after = await reader.readFacebookInbox(page, READ_FAST, memory);
      expect(after.threads.find((x) => x.external_thread_id === idOf(tundra()))!.messages.at(-1)).toMatchObject({ direction: 'OUT', body: text, external_message_id: (out as { external_message_id: string }).external_message_id });
    }, 90_000);

    // Review of 6bd73d5: a reply of two or three lines grows the composer; a log that then no longer stands at its bottom
    // must not refuse the send with the typed text left behind (every later try would refuse composer_not_empty).
    it('is answered when typing the reply moves its log up from its bottom', async () => {
      const spec = { ...tundra(), messages: talk(8) };
      const fb = new FakeDockFacebook([spec]);
      fb.virtualWindow = 6;
      fb.composerGrowPx = 30;
      const { page } = await open(fb);
      const memory = memoryChatMemory();
      await reader.readFacebookInbox(page, READ_FAST, memory);
      const text = 'Tuesday works. Would 10:00 AM or 1:00 PM work? We are at Pilot Toyota of Fairview.';
      expect(await sender.sendFacebookReply(page, idOf(tundra()), text, { timing: { ...FAST, readBackMs: 6_000 }, memory })).toEqual({ outcome: 'sent', external_message_id: expect.any(String) });
      expect(fb.sends).toEqual([{ key: keyOf(tundra()), text }]);
    }, 60_000);

    it('a sent reply already in its newest part is not sent again', async () => {
      const spec = { ...tundra(), messages: talk(8) };
      const fb = new FakeDockFacebook([spec]);
      fb.virtualWindow = 6;
      const { page } = await open(fb);
      const memory = memoryChatMemory();
      await reader.readFacebookInbox(page, READ_FAST, memory);
      spec.messages.push({ who: 'Buyer One', text: 'message 9' }, { who: 'You', text: 'Tuesday works.' });
      await reader.readFacebookInbox(page, READ_FAST, memory);
      await expect(sender.sendFacebookReply(page, idOf(tundra()), 'Tuesday works.', { timing: FAST, memory })).rejects.toThrow('REPLY_ALREADY_PRESENT');
      expect(fb.sends).toEqual([]);
    }, 60_000);

    it('without memory, one whose start and newest part share nothing is refused before anything is typed', async () => {
      const fb = new FakeDockFacebook([{ ...tundra(), messages: talk(14) }]);
      fb.virtualWindow = 6;
      const { page } = await open(fb);
      await expect(sender.sendFacebookReply(page, idOf(tundra()), 'Tuesday works.', { timing: FAST })).rejects.toThrow('REPLY_HISTORY_INCOMPLETE');
      expect(fb.sends).toEqual([]);
      expect(fb.topLoads).toBe(1); // moved up once, never back and forth
    }, 60_000);

    it('is left out when more new messages came than its newest part shows, and nothing is remembered anew', async () => {
      const spec = { ...tundra(), messages: talk(8) };
      const fb = new FakeDockFacebook([spec]);
      fb.virtualWindow = 6;
      const { page } = await open(fb);
      const memory = memoryChatMemory();
      await reader.readFacebookInbox(page, READ_FAST, memory);
      const before = memory.get(idOf(tundra()));
      for (let i = 9; i <= 14; i++) spec.messages.push({ who: 'Buyer One', text: `message ${i}` });
      const r = await reader.readFacebookInbox(page, READ_FAST, memory);
      expect(r.threads).toEqual([]);
      expect(r.skipped).toEqual(['history_incomplete']);
      expect(reader.inboxReadNotes(r).long).toMatchObject({ unplaced: 1 });
      expect(memory.get(idOf(tundra()))).toEqual(before);
    }, 60_000);
  });

  it('an account with no Marketplace row in its chats has no Marketplace conversations', async () => {
    const fb = new FakeDockFacebook([tundra()]);
    fb.popupNoMarketplace = true;
    const { page } = await open(fb);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.threads).toEqual([]);
    expect(r.skipped).toEqual([]);
  }, 60_000);

  it('also reads when the panel stays open after a row is clicked', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    fb.popupStaysOpen = true;
    const { page } = await open(fb);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
  }, 60_000);

  // #506, live 2026-12-13 (one Pilot Dealer account, every read from 06:15Z stopped as dialog_open): the page held the header's
  // Notifications panel, not shown (0×0, checkVisibility false), with a "login from a new device" notification linking to
  // /login_alerts/start/. The link made the held panel count as an open dialog.
  describe('the held Notifications panel with a login-alert notification (#506)', () => {
    const LOGIN_ALERT = 'https://www.facebook.com/login_alerts/start/?notif_t=login_alerts_new_device&ref=notif';
    const CHECKPOINT = 'https://www.facebook.com/checkpoint/block/?next=%2F';

    it('does not stop the read, and a reply is sent', async () => {
      const fb = new FakeDockFacebook([tundra(), camry()]);
      fb.notifications = 'hidden';
      fb.notificationLink = LOGIN_ALERT;
      const { page } = await open(fb);
      const r = await reader.readFacebookInbox(page, READ_FAST);
      expect(r.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
      const out = await sender.sendFacebookReply(page, idOf(camry()), 'Yes, it is. When can you come by?', { timing: FAST });
      expect(out).toMatchObject({ outcome: 'sent' });
      expect(fb.sends).toEqual([{ key: keyOf(camry()), text: 'Yes, it is. When can you come by?' }]);
    }, 60_000);

    it('does not stop the read on the inbox page either', async () => {
      const fb = new FakeDockFacebook([tundra(), camry()]);
      fb.inboxHeader = true;
      fb.notifications = 'hidden';
      fb.notificationLink = LOGIN_ALERT;
      const { page } = await open(fb);
      await page.goto(`${FB}/marketplace/inbox/`);
      const r = await reader.readFacebookInbox(page, READ_FAST);
      expect(r.threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra()), idOf(camry())]);
    }, 60_000);

    it('a checkpoint link in a held notification does not stop the read either', async () => {
      const fb = new FakeDockFacebook([tundra()]);
      fb.notifications = 'hidden';
      fb.notificationLink = CHECKPOINT;
      const { page } = await open(fb);
      expect((await reader.readFacebookInbox(page, READ_FAST)).threads.map((t) => t.external_thread_id)).toEqual([idOf(tundra())]);
    }, 60_000);

    it('on screen it still stops the read, and nothing is sent', async () => {
      const fb = new FakeDockFacebook([tundra(), camry()]);
      fb.notifications = 'open';
      fb.notificationLink = LOGIN_ALERT;
      const { page } = await open(fb);
      await expect(reader.readFacebookInbox(page, READ_FAST)).rejects.toThrow(/dialog_open/);
      await expect(sender.sendFacebookReply(page, idOf(camry()), 'Yes, it is.', { timing: FAST })).rejects.toThrow();
      expect(fb.sends).toEqual([]);
    }, 60_000);

    it('held but holding a form still stops the read as an open dialog', async () => {
      const fb = new FakeDockFacebook([tundra(), camry()]);
      fb.notifications = 'hidden';
      fb.notificationLink = LOGIN_ALERT;
      fb.notificationsField = 'form';
      const { page } = await open(fb);
      await expect(reader.readFacebookInbox(page, READ_FAST)).rejects.toThrow(/dialog_open/);
    }, 60_000);

    it('held but holding a password field still stops the read (the sign-in check wins)', async () => {
      const fb = new FakeDockFacebook([tundra(), camry()]);
      fb.notifications = 'hidden';
      fb.notificationLink = LOGIN_ALERT;
      fb.notificationsField = 'password';
      const { page } = await open(fb);
      await expect(reader.readFacebookInbox(page, READ_FAST)).rejects.toThrow(/LOGGED_OUT|dialog_open/);
    }, 60_000);
  });

  it('a long conversation that shows only its newest messages is read from its start after the log is moved to its top', async () => {
    const long: ThreadSpec = { ...tundra(), messages: Array.from({ length: 12 }, (_, i) => ({ who: i % 2 === 0 ? 'Buyer One' : 'You', text: `message ${i + 1}` })) };
    const fb = new FakeDockFacebook([long, camry()]);
    fb.lazyNewest = 4;
    const { page } = await open(fb);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual([]);
    expect(r.threads.map((t) => t.messages.length)).toEqual([12, 1]);
    expect(r.threads[0]!.messages[0]!.body).toBe('message 1');
    expect(fb.earlierLoads).toBe(1);
  }, 60_000);

  // #374, live 2026-12-07 18:59Z (082d6bb, Pilot Dealer): the read had read a long chat from its start after moving its log
  // to the top, then the reply's own check of that chat ended FACEBOOK_REPLY_UNREADABLE:history_incomplete, nothing
  // sent: the check never moved the log. The check, the send and the read-back now take the reader's same step.
  it('a reply in a long conversation that shows only its newest messages moves the log to its top, checks, sends and finds it', async () => {
    const long: ThreadSpec = { ...tundra(), messages: Array.from({ length: 11 }, (_, i) => ({ who: i % 2 === 0 ? 'Buyer One' : 'You', text: `message ${i + 1}` })) };
    const fb = new FakeDockFacebook([long, camry()]);
    fb.lazyNewest = 4;
    fb.inboxHeader = true;
    const { page, urls } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual([]);
    const newest = r.threads[0]!.messages.at(-1)!;
    expect(newest).toMatchObject({ direction: 'IN', body: 'message 11' });
    const text = 'Tuesday works. Would 10:00 AM or 1:00 PM work?';
    const loadsBefore = fb.earlierLoads;
    expect(await sender.findFacebookReply(page, idOf(long), newest.external_message_id, text, { timing: FAST })).toEqual({ state: 'absent' });
    expect(await sender.sendFacebookReply(page, idOf(long), text, { timing: FAST })).toMatchObject({ outcome: 'sent' });
    expect(fb.sends).toEqual([{ key: keyOf(long), text }]);
    expect(await sender.findFacebookReply(page, idOf(long), newest.external_message_id, text, { timing: FAST })).toMatchObject({ state: 'present' });
    expect(fb.earlierLoads - loadsBefore).toBe(3); // one per opening of the chat: the check, the send, the read-back
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
    expect([fb.homeLoads, fb.inboxLoads, urls.length]).toEqual([0, 1, 1]);
  }, 60_000);

  // #374, live 2026-12-07 19:45Z: the D89 resend to that long chat passed every check and was sent, then the read-back
  // ended UNKNOWN REPLY_history_incomplete: after the send the box showed only its newest messages again, and the
  // read-back never moved the log. It now takes the reader's step too, and finds the reply.
  it('the read-back of a reply in a long conversation that is drawn anew after the send moves the log to its top and finds the reply', async () => {
    const long: ThreadSpec = { ...tundra(), messages: Array.from({ length: 11 }, (_, i) => ({ who: i % 2 === 0 ? 'Buyer One' : 'You', text: `message ${i + 1}` })) };
    const fb = new FakeDockFacebook([long, camry()]);
    fb.lazyNewest = 4;
    fb.inboxHeader = true;
    fb.redrawAfterSend = true;
    const { page } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    await reader.readFacebookInbox(page, READ_FAST);
    const text = 'Tuesday works. Would 10:00 AM or 1:00 PM work?';
    const loadsBefore = fb.earlierLoads;
    expect(await sender.sendFacebookReply(page, idOf(long), text, { timing: { ...FAST, readBackMs: 6_000 } })).toEqual({ outcome: "sent", external_message_id: expect.any(String) });
    expect(fb.sends).toEqual([{ key: keyOf(long), text }]);
    expect(fb.earlierLoads - loadsBefore).toBe(2); // the send's check, then the read-back
    expect(new URL(page.url()).pathname).toBe('/marketplace/inbox/');
  }, 60_000);

  // #374 diagnostics: the page address as a shape (never a profile's name), and a look at a left-out thread's top.
  it('logs page addresses as shapes, a profile as <profile>', () => {
    expect(reader.pathShape(`${FB}/marketplace/inbox/`)).toBe('/marketplace/inbox/');
    expect(reader.pathShape(`${FB}/messages/t/123456/`)).toBe('/messages/t/######/');
    expect(reader.pathShape(`${FB}/founder-b.johnston1773/`)).toBe('/<profile>/');
    expect(reader.pathShape(`${FB}/someone/photos`)).toBe('/<profile>/...');
    expect(reader.pathShape(`${FB}/`)).toBe('/');
  });

  it('a thread left out as history_incomplete carries counts and word categories of its top, and no click moved the page', async () => {
    const fb = new FakeDockFacebook([{ ...tundra(), partial: true, messages: [{ who: 'Buyer One', text: 'Hello?' }, { who: 'Buyer One', text: 'Still for sale?' }] }, camry()]);
    fb.inboxHeader = true;
    const { page } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual(['history_incomplete']);
    const notes = reader.inboxReadNotes(r);
    expect(notes.moves).toEqual([]);
    const top = notes.left_out[0]!.top!;
    expect(top).toMatchObject({ bubbles: 2, log_started_text: 0, started_bubbles: { self: 0, buyer: 0, other: 0 } });
    expect(top['shapes']).toEqual(['buyer @#:## PM len6', 'buyer @#:## PM len15']);
    expect(JSON.stringify(notes)).not.toMatch(/Buyer One|Hello|Still for sale|Tundra/);
  }, 60_000);

  // #374, seen live 2026-12-07 03:34Z: a buyer's chat that holds all of its messages shows Facebook's conversation
  // header above them and no opening line. That header marks the start, so the chat is read and can be answered.
  const noOpening = (): ThreadSpec => ({ ...tundra(), partial: true, convoTop: true, messages: [{ who: 'Buyer One', text: 'Hello?' }, { who: 'Buyer One', text: 'Still for sale?' }] });

  it('a buyer chat with Facebook’s conversation header and no opening line is read from its start, with stable ids', async () => {
    const fb = new FakeDockFacebook([noOpening(), camry()]);
    fb.inboxHeader = true;
    const { page } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual([]);
    const t = r.threads.find((x) => x.external_thread_id === idOf(tundra()))!;
    expect(t.messages.map((m) => [m.direction, m.body])).toEqual([['IN', 'Hello?'], ['IN', 'Still for sale?']]);
    expect(t.messages[0]!.external_message_id).toBe(reader.messageIdFor(idOf(tundra()), 'IN', 0, 'Hello?'));
    expect(reader.newestUnansweredBuyerMessage(t)!.body).toBe('Still for sale?');
  }, 60_000);

  it('without that header a chat with no opening line is still left out (history_incomplete)', async () => {
    const fb = new FakeDockFacebook([{ ...noOpening(), convoTop: false }]);
    const { page } = await open(fb);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.skipped).toEqual(['history_incomplete']);
  }, 60_000);

  it('a chat the salesperson started (“You started this chat.”) is left out as self_started, never answered', async () => {
    const fb = new FakeDockFacebook([{ ...tundra(), partial: true, convoTop: true, messages: [{ who: 'You', text: 'You started this chat.' }, { who: 'You', text: 'Hi, is your truck for sale?' }, { who: 'Buyer One', text: 'Yes' }] }]);
    const { page } = await open(fb);
    const r = await reader.readFacebookInbox(page, READ_FAST);
    expect(r.threads).toEqual([]);
    expect(r.skipped).toEqual(['self_started']);
  }, 60_000);

  it('a reply in a chat with the conversation header and no opening line is sent and verified', async () => {
    const fb = new FakeDockFacebook([noOpening(), camry()]);
    fb.inboxHeader = true;
    const { page } = await open(fb);
    await page.goto(`${FB}/marketplace/inbox/`);
    const out = await sender.sendFacebookReply(page, idOf(tundra()), 'Yes, it is. When can you come by?', { timing: FAST });
    expect(out).toMatchObject({ outcome: 'sent' });
    expect(fb.sends).toEqual([{ key: keyOf(tundra()), text: 'Yes, it is. When can you come by?' }]);
  }, 60_000);

  it('sends a reply in the chat box opened from the pop-up, without the inbox page', async () => {
    const fb = new FakeDockFacebook([tundra(), camry()]);
    const { page, urls } = await open(fb);
    const out = await sender.sendFacebookReply(page, idOf(camry()), 'Yes, it is. When can you come by?', { timing: FAST });
    expect(out).toMatchObject({ outcome: 'sent' });
    expect(fb.sends).toEqual([{ key: keyOf(camry()), text: 'Yes, it is. When can you come by?' }]);
    expect(urls.filter((u) => u.startsWith('/marketplace'))).toEqual([]);
  }, 60_000);
});
