// The D37 Facebook reply sender (task inb-2): headless Chromium against a routed, stateful fake of one account's threads
// (test/fixtures/fb-inbox/reply.ts; every request is fulfilled here, nothing reaches the network). SIMULATED evidence
// only: every selector, path and phrase is UNVERIFIED against live Facebook until a supervised live run.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { PreconditionError, SessionLostError, type AdapterContext, type MarketplaceAdapter } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError } from '../src/worker/extension/bridge.js';
import { FacebookAccountRestrictedError, INBOX_PATH, readFacebookInbox, type InboxReadTiming } from '../src/worker/adapters/facebook_inbox_read.js';
import {
  facebookReplyFunctions,
  findFacebookReply,
  findReply,
  sendFacebookReply,
  sendReply,
  type ReplyTiming,
} from '../src/worker/adapters/facebook_inbox_reply.js';
import { checkpointPage, inboxPage, loginPage, restrictedPage, type ThreadSpec } from './fixtures/fb-inbox/pages.js';
import { eventsOn, FakeFacebook, type FakeThread } from './fixtures/fb-inbox/reply.js';

const FAST: ReplyTiming = { capMs: 900, pollMs: 40, totalMs: 20_000, navTimeoutMs: 5_000, actionTimeoutMs: 2_000, readBackMs: 1_500 };
const READ_FAST: InboxReadTiming = { capMs: 900, pollMs: 40, totalMs: 20_000, maxThreads: 25, navTimeoutMs: 5_000, clickTimeoutMs: 2_000 };
const T1 = '7100000000000001';
const T2 = '7100000000000002';
const ITEM_A = '1000000000001';
const ITEM_B = '1000000000002';
const ID_A = `fb:${ITEM_A}:${T1}`;
const ID_B = `fb:${ITEM_B}:${T2}`;
const REPLY = 'Yes, Saturday at 10 works. See you then.';
const fast = facebookReplyFunctions(FAST);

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

const threadA = (): ThreadSpec => ({
  buyer: 'Buyer One',
  title: '2021 Honda Accord EX',
  itemIds: [ITEM_A],
  messages: [
    { who: 'Buyer One', text: 'Hi, is this available?' },
    { who: 'You', text: 'Yes, it is.' },
    { who: 'Buyer One', text: 'Can I see it Saturday?' },
  ],
});
const threadB = (): ThreadSpec => ({
  buyer: 'Buyer Two',
  title: '2020 Toyota Camry SE',
  itemIds: [ITEM_B],
  messages: [{ who: 'Buyer Two', text: 'Is the price firm?' }],
});

function fake(a: Partial<FakeThread> = {}, b: Partial<FakeThread> = {}): FakeFacebook {
  return new FakeFacebook({ [T1]: { spec: threadA(), ...a }, [T2]: { spec: threadB(), ...b } });
}

/** A fresh context (its own cookies and storage, as an account's own profile) served by `fb`. */
async function open(fb: FakeFacebook): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  await fb.serve(context);
  return context.newPage();
}

const ctxFor = (page: Page, account_id = 'acct_1'): AdapterContext => ({
  page,
  account: { account_id, platform: 'facebook_marketplace', platform_base_url: 'https://www.facebook.com', expected_handle: null },
  photoBytes: async () => Buffer.alloc(0),
});

const inputEvents = (evs: Array<{ type: string }>) => evs.filter((e) => ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste'].includes(e.type));

async function definite(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ActionDefiniteFailureError);
  return (err as ActionDefiniteFailureError).reason;
}

describe('the contract', () => {
  it('sendReply and findReply have the MarketplaceAdapter signatures', () => {
    expectTypeOf(sendReply).toEqualTypeOf<MarketplaceAdapter['sendReply']>();
    expectTypeOf(findReply).toEqualTypeOf<MarketplaceAdapter['findReply']>();
    expectTypeOf(fast.sendReply).toEqualTypeOf<MarketplaceAdapter['sendReply']>();
    expectTypeOf(fast.findReply).toEqualTypeOf<MarketplaceAdapter['findReply']>();
  });

  it('the module source sends with one Enter and enters text with one insertText: no typing, clicks, mouse or humanization', () => {
    const src = readFileSync(new URL('../src/worker/adapters/facebook_inbox_reply.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const banned of ['.type(', '.fill(', '.click(', '.tap(', 'mouse', 'delay', 'Math.random', 'execCommand', 'dispatchEvent', 'setInputFiles', 'selectOption', 'keyboard.down', 'keyboard.up']) {
      expect(src.includes(banned), banned).toBe(false);
    }
    expect(src.match(/keyboard\.press\(/g)?.length).toBe(1);
    expect(src.match(/keyboard\.insertText\(/g)?.length).toBe(1);
  });
});

describe('sending a reply', () => {
  it('lands in the right thread, verifies by read-back, and its id is the one the inbox reader gives', async () => {
    const fb = fake();
    const page = await open(fb);
    const res = await sendFacebookReply(page, ID_A, REPLY, { timing: FAST, expect: { buyer: 'Buyer One', title: '2021 Honda Accord EX' } });
    expect(res.outcome).toBe('sent');
    expect(fb.sends).toEqual([{ threadId: T1, text: REPLY }]);
    expect(fb.threads[T2]!.spec.messages).toEqual(threadB().messages);
    const evs = await eventsOn(page);
    expect(evs.filter((e) => e.type === 'keydown')).toHaveLength(1); // the one Enter
    expect(evs.filter((e) => e.type === 'click')).toHaveLength(0);
    if (res.outcome !== 'sent') return;
    // The same id from a fresh read: findReply and the inbox reader agree.
    const found = await findFacebookReply(page, ID_A, null, REPLY, { timing: FAST });
    expect(found).toEqual({ state: 'present', external_message_id: res.external_message_id });
    fb.pages[INBOX_PATH] = inboxPage([
      { buyer: 'Buyer One', title: '2021 Honda Accord EX', opens: T1 },
      { buyer: 'Buyer Two', title: '2020 Toyota Camry SE', opens: T2 },
    ]);
    const read = await readFacebookInbox(page, READ_FAST);
    const t = read.threads.find((x) => x.external_thread_id === ID_A)!;
    expect(t.messages.at(-1)).toMatchObject({ direction: 'OUT', body: REPLY, external_message_id: res.external_message_id });
    expect(fb.outsideOrigins).toEqual([]);
  });

  it('with Facebook message ids, the reply is reported by its fbm: id', async () => {
    const spec = threadA();
    spec.messages = spec.messages.map((m, i) => ({ ...m, fbId: `mid.${100 + i}` }));
    const fb = fake({ spec, fbIds: true });
    const page = await open(fb);
    const res = await sendFacebookReply(page, ID_A, REPLY, { timing: FAST });
    expect(res).toEqual({ outcome: 'sent', external_message_id: 'fbm:mid.9000000' });
  });

  it('the adapter-shaped sendReply resolves on a verified send', async () => {
    const fb = fake();
    const page = await open(fb);
    await expect(fast.sendReply(ctxFor(page), ID_A, REPLY)).resolves.toBeUndefined();
    expect(fb.sends).toHaveLength(1);
  });
});

describe('refusals before any input (nothing was sent)', () => {
  it('a thread switched under the composer on focus refuses before input', async () => {
    const fb = fake({ focusHook: 'switch' });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_THREAD_CHANGED');
    expect(inputEvents(await eventsOn(page))).toEqual([]);
    expect(fb.sends).toEqual([]);
  });

  it('a composer relabelled to another thread on focus refuses before input', async () => {
    const fb = fake({ focusHook: 'relabel_composer' });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_COMPOSER_MISMATCH');
    expect(inputEvents(await eventsOn(page))).toEqual([]);
    expect(fb.sends).toEqual([]);
  });

  it('focus that does not stay on the composer refuses before input', async () => {
    const fb = fake({ focusHook: 'steal_focus' });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_COMPOSER_NOT_FOCUSED');
    expect(inputEvents(await eventsOn(page))).toEqual([]);
  });

  it('a composer that already holds a draft is never extended', async () => {
    const fb = fake({ draft: 'half a sentence' });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_COMPOSER_NOT_EMPTY');
    expect(inputEvents(await eventsOn(page))).toEqual([]);
    expect(fb.sends).toEqual([]);
  });

  it('a thread switched after the text went in refuses before Enter', async () => {
    const fb = fake({ focusHook: 'switch_on_input' });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_THREAD_CHANGED');
    expect((await eventsOn(page)).filter((e) => e.type === 'keydown')).toEqual([]);
    expect(fb.sends).toEqual([]);
  });

  it('a header naming another buyer or listing than expected refuses (no title-only match)', async () => {
    const fb = fake();
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST, expect: { buyer: 'Someone Else', title: '2021 Honda Accord EX' } }))).toBe(
      'REPLY_IDENTITY_MISMATCH',
    );
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST, expect: { buyer: 'Buyer One', title: '2021 Honda Accord' } }))).toBe(
      'REPLY_IDENTITY_MISMATCH',
    );
    expect(inputEvents(await eventsOn(page))).toEqual([]);
  });

  it('a thread whose listing link is another item than the thread id names refuses', async () => {
    const spec = threadA();
    spec.itemIds = [ITEM_B];
    const fb = fake({ spec });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_LISTING_MISMATCH');
  });

  it('a second open conversation on the page refuses', async () => {
    const other = `<div aria-label="Conversation titled Buyer Two · 2020 Toyota Camry SE"><span dir="auto">Buyer Two</span></div>` +
      `<div role="grid" aria-label="Messages in conversation titled Buyer Two · 2020 Toyota Camry SE"></div>` +
      `<div contenteditable="true" role="textbox" aria-label="Write to Buyer Two · 2020 Toyota Camry SE"></div>`;
    const fb = fake({ outside: other });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_AMBIGUOUS_THREAD');
    expect(fb.sends).toEqual([]);
  });

  it('text with a line break, control characters, surrounding space or none at all is refused before navigation', async () => {
    const fb = fake();
    const page = await open(fb);
    for (const bad of ['', '   ', 'two\nlines', 'tab\there', ' padded', 'x'.repeat(10_001)]) {
      expect(await definite(sendFacebookReply(page, ID_A, bad, { timing: FAST }))).toBe('REPLY_TEXT_INVALID');
    }
    expect(await definite(sendFacebookReply(page, 'fb:abc:123', REPLY, { timing: FAST }))).toBe('REPLY_THREAD_ID_INVALID');
    expect(page.url()).toBe('about:blank');
  });

  it('an identical reply already sent since the buyer last spoke is refused, so sendReply never sends it twice', async () => {
    const spec = threadA();
    spec.messages = [...spec.messages, { who: 'You', text: REPLY }];
    const fb = fake({ spec });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_ALREADY_PRESENT');
    expect(inputEvents(await eventsOn(page))).toEqual([]);
    expect(fb.sends).toEqual([]);
  });

  it('a thread whose message ids are not stable (start of history not in view) is refused', async () => {
    const spec = { ...threadA(), partial: true };
    const fb = fake({ spec });
    const page = await open(fb);
    expect(await definite(sendFacebookReply(page, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_HISTORY_INCOMPLETE');
  });
});

describe('after the send: UNKNOWN unless a read-back proves it, never a second send', () => {
  it('a page closed right after the send ends UNKNOWN, and a fresh read settles it', async () => {
    const fb = fake();
    fb.mode = 'close_page';
    const page = await open(fb);
    const res = await sendFacebookReply(page, ID_A, REPLY, { timing: FAST });
    expect(res).toEqual({ outcome: 'unknown', observed: 'page_closed' });
    expect(fb.sends).toHaveLength(1);
    const again = await page.context().newPage();
    const found = await findFacebookReply(again, ID_A, null, REPLY, { timing: FAST });
    expect(found.state).toBe('present');
  });

  it('a browser restart between send and read-back ends UNKNOWN; findReply on the new browser settles it, and a resend is refused', async () => {
    const fb = fake();
    fb.mode = 'close_context';
    const page = await open(fb);
    const res = await sendFacebookReply(page, ID_A, REPLY, { timing: FAST });
    expect(res).toEqual({ outcome: 'unknown', observed: 'page_closed' });
    fb.mode = 'deliver';
    const restarted = await open(fb); // the same account's data, a new browser context
    const found = await findFacebookReply(restarted, ID_A, null, REPLY, { timing: FAST });
    expect(found.state).toBe('present');
    expect(await fast.findReply(ctxFor(restarted), ID_A, null, REPLY)).toEqual({ external_message_id: (found as { external_message_id: string }).external_message_id });
    expect(await definite(sendFacebookReply(restarted, ID_A, REPLY, { timing: FAST }))).toBe('REPLY_ALREADY_PRESENT');
    expect(fb.sends).toHaveLength(1);
  });

  it('a send the page never shows is UNKNOWN (never sent without a read-back), and only a later read makes it present', async () => {
    const fb = fake();
    fb.mode = 'record_only';
    const page = await open(fb);
    const res = await sendFacebookReply(page, ID_A, REPLY, { timing: FAST });
    expect(res).toEqual({ outcome: 'unknown', observed: 'reply_not_seen' });
    expect((await eventsOn(page)).filter((e) => e.type === 'keydown')).toHaveLength(1); // one Enter, no second try
    expect(fb.sends).toHaveLength(1);
    const found = await findFacebookReply(page, ID_A, null, REPLY, { timing: FAST });
    expect(found.state).toBe('present');
  });

  it('the adapter-shaped sendReply throws ActionOutcomeUnknownError on an unknown outcome', async () => {
    const fb = fake();
    fb.mode = 'record_only';
    const page = await open(fb);
    const err = await fast.sendReply(ctxFor(page), ID_A, REPLY).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('REPLY_reply_not_seen');
  });

  it('a bubble with other text is not our reply: UNKNOWN', async () => {
    const fb = fake();
    fb.mode = 'wrong_text';
    const page = await open(fb);
    expect(await sendFacebookReply(page, ID_A, REPLY, { timing: FAST })).toEqual({ outcome: 'unknown', observed: 'reply_not_seen' });
  });

  it('a send that never reached Facebook is UNKNOWN, and findReply after the anchor says absent', async () => {
    const fb = fake();
    fb.mode = 'ignore';
    const page = await open(fb);
    expect(await sendFacebookReply(page, ID_A, REPLY, { timing: FAST })).toEqual({ outcome: 'unknown', observed: 'reply_not_seen' });
    const before = await findFacebookReply(page, ID_A, null, 'Yes, it is.', { timing: FAST });
    expect(before.state).toBe('present');
    expect(await findFacebookReply(page, ID_A, null, REPLY, { timing: FAST })).toEqual({ state: 'absent' });
    expect(await fast.findReply(ctxFor(page), ID_A, null, REPLY)).toBeNull();
  });
});

describe('findReply', () => {
  it('counts only our OUT messages after the anchor', async () => {
    const fb = fake();
    const page = await open(fb);
    const anchorRead = await findFacebookReply(page, ID_A, null, 'Yes, it is.', { timing: FAST });
    expect(anchorRead.state).toBe('present');
    const anchor = (anchorRead as { external_message_id: string }).external_message_id;
    // "Yes, it is." is before itself, never after: absent after the anchor.
    expect(await findFacebookReply(page, ID_A, anchor, 'Yes, it is.', { timing: FAST })).toEqual({ state: 'absent' });
    expect(await findFacebookReply(page, ID_A, 'fbh:not-in-this-thread', REPLY, { timing: FAST })).toEqual({ state: 'unknown', observed: 'anchor_not_visible' });
  });

  it('an unreadable thread is unknown, never absent; the adapter shape throws', async () => {
    const fb = fake({ spec: { ...threadA(), partial: true } });
    const page = await open(fb);
    expect(await findFacebookReply(page, ID_A, null, REPLY, { timing: FAST })).toEqual({ state: 'unknown', observed: 'history_incomplete' });
    await expect(fast.findReply(ctxFor(page), ID_A, null, REPLY)).rejects.toBeInstanceOf(PreconditionError);
    // Upper case, so the cloud keeps it on the job as its code (live 2026-12-07 18:59Z the lower-case one was dropped and
    // the job page said only PRECONDITION_FAILED).
    await expect(fast.findReply(ctxFor(page), ID_A, null, REPLY)).rejects.toThrow(/^FACEBOOK_REPLY_UNREADABLE:HISTORY_INCOMPLETE$/);
  });

  it('a thread id that does not name this thread\'s listing is unknown', async () => {
    const fb = fake();
    const page = await open(fb);
    expect(await findFacebookReply(page, `fb:${ITEM_B}:${T1}`, null, REPLY, { timing: FAST })).toEqual({ state: 'unknown', observed: 'listing_mismatch' });
  });
});

describe('accounts and session stops', () => {
  it('two accounts stay isolated: a send on one never shows on, or is sent from, the other', async () => {
    const one = fake();
    const two = fake();
    const p1 = await open(one);
    const p2 = await open(two);
    expect(p1.context()).not.toBe(p2.context());
    expect((await sendFacebookReply(p1, ID_A, REPLY, { timing: FAST })).outcome).toBe('sent');
    expect(one.sends).toHaveLength(1);
    expect(two.sends).toEqual([]);
    expect(await findFacebookReply(p2, ID_A, null, REPLY, { timing: FAST })).toEqual({ state: 'absent' });
    expect((await findFacebookReply(p1, ID_A, null, REPLY, { timing: FAST })).state).toBe('present');
    expect(p2.url()).toContain(`/messages/t/${T1}/`);
    expect((await sendFacebookReply(p2, ID_B, 'Not firm, but close.', { timing: FAST })).outcome).toBe('sent');
    expect(one.sends).toHaveLength(1);
  });

  it('a logged-out page stops send and find with SessionLostError(LOGGED_OUT); nothing is sent', async () => {
    const fb = fake();
    fb.pages['/login/'] = loginPage();
    fb.redirects[`/messages/t/${T1}/`] = '/login/';
    const page = await open(fb);
    await expect(sendFacebookReply(page, ID_A, REPLY, { timing: FAST })).rejects.toMatchObject({ constructor: SessionLostError, state: 'LOGGED_OUT' });
    await expect(findFacebookReply(page, ID_A, null, REPLY, { timing: FAST })).rejects.toMatchObject({ constructor: SessionLostError, state: 'LOGGED_OUT' });
    expect(fb.sends).toEqual([]);
  });

  it('a checkpoint stops with SessionLostError(CHALLENGED), and a restriction with FacebookAccountRestrictedError', async () => {
    const fb = fake();
    fb.pages['/checkpoint/'] = checkpointPage();
    fb.redirects[`/messages/t/${T1}/`] = '/checkpoint/';
    fb.pages[`/messages/t/${T2}/`] = restrictedPage().replace('</body>', '');
    const page = await open(fb);
    await expect(sendFacebookReply(page, ID_A, REPLY, { timing: FAST })).rejects.toMatchObject({ constructor: SessionLostError, state: 'CHALLENGED' });
    await expect(findFacebookReply(page, ID_A, null, REPLY, { timing: FAST })).rejects.toMatchObject({ constructor: SessionLostError, state: 'CHALLENGED' });
    await expect(sendFacebookReply(page, ID_B, REPLY, { timing: FAST })).rejects.toBeInstanceOf(FacebookAccountRestrictedError);
    expect(fb.sends).toEqual([]);
  });
});
