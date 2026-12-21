import type { BrowserContext } from 'playwright';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../src/shared/log.js';
import type { InboxHintAnswer } from '../src/shared/protocol.js';
import { InboxWatcher, SIGNAL_SCRIPT, pageKind, parseSignal, unreadOf, type InboxSignal } from '../src/worker/inbox-watch.js';

/*
 * The inbox watch (D69): a look at numbers Facebook already shows on an account's open page, and one question to the
 * cloud when the unread count goes up. Stand-in pages here, plus the page script on a real Chromium with a made-up page.
 * What the live Facebook page really shows is UNVERIFIED until seen there.
 */

const signal = (o: Partial<InboxSignal> = {}): InboxSignal => ({ path: '/marketplace/inbox/', title: 0, messenger: 0, rows: 3, labels: ['Messenger'], ...o });

class FakePage {
  evaluations = 0;
  closed = false;
  constructor(
    public current: InboxSignal | (() => unknown),
    private readonly address = 'https://www.facebook.com/marketplace/inbox/',
  ) {}
  isClosed = () => this.closed;
  url = () => this.address;
  async evaluate(script: string): Promise<unknown> {
    expect(script).toBe(SIGNAL_SCRIPT); // the one read-only script, nothing else ever runs in the page
    this.evaluations++;
    return typeof this.current === 'function' ? this.current() : this.current;
  }
}

function rig(opts: { pages?: FakePage[]; state?: string; answers?: (InboxHintAnswer | Error)[]; rowsTrigger?: boolean } = {}) {
  const page = new FakePage(signal());
  const pages = opts.pages ?? [page];
  const clock = { t: 1_000_000 };
  const asked: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const lines: { msg: string; fields: Record<string, unknown> }[] = [];
  const logger: Logger = { log: (_l: string, msg: string, fields: Record<string, unknown> = {}) => void lines.push({ msg, fields }), child: () => logger } as unknown as Logger;
  const state = { value: opts.state ?? 'RUNNING' };
  const launches: string[] = [];
  const watcher = new InboxWatcher(
    {
      browsers: {
        state: () => state.value,
        openContext: () => (state.value === 'RUNNING' ? ({ pages: () => pages } as unknown as BrowserContext) : null),
        // A look must never launch anything: these exist on the real supervisor and are never passed to the watcher.
        ...({ context: (id: string) => launches.push(id), page: (id: string) => launches.push(id) } as object),
      },
      client: {
        inboxHint: async (id) => {
          asked.push(id);
          const next = answers.shift() ?? { queued: true };
          if (next instanceof Error) throw next;
          return next;
        },
      },
      logger,
      now: () => clock.t,
    },
    { watchMs: 3_000, ...(opts.rowsTrigger ? { rowsTrigger: true } : {}) },
  );
  /** One look, then the next one is due. */
  const look = async () => {
    await watcher.look(['acc_1']);
    clock.t += 3_000;
  };
  return { watcher, page, pages, clock, asked, lines, state, launches, look };
}

describe('the inbox watch', () => {
  it('asks the cloud for a read when the unread count on the open page goes up, and only then', async () => {
    const r = rig();
    await r.look(); // the first look is only where it starts from
    await r.look();
    expect(r.asked).toEqual([]);
    r.page.current = signal({ messenger: 1, title: 1 });
    await r.look();
    expect(r.asked).toEqual(['acc_1']);
    await r.look(); // still 1: nothing new
    r.page.current = signal({ messenger: 0, title: 0 }); // somebody read it
    await r.look();
    expect(r.asked).toEqual(['acc_1']);
    r.page.current = signal({ messenger: 2 });
    await r.look();
    expect(r.asked).toEqual(['acc_1', 'acc_1']);
  });

  it('an unread count that is already there when watching starts asks for nothing (the timed read has it)', async () => {
    const r = rig({ pages: [new FakePage(signal({ messenger: 4 }))] });
    await r.look();
    await r.look();
    expect(r.asked).toEqual([]);
  });

  it('looks at each page at most once per interval, with the one read-only script', async () => {
    const r = rig();
    await r.watcher.look(['acc_1']);
    await r.watcher.look(['acc_1']);
    r.clock.t += 2_999;
    await r.watcher.look(['acc_1']);
    expect(r.page.evaluations).toBe(1);
    r.clock.t += 1;
    await r.watcher.look(['acc_1']);
    expect(r.page.evaluations).toBe(2);
  });

  it('goes by the tab title when the page shows no Messenger count', async () => {
    const r = rig({ pages: [new FakePage(signal({ messenger: null, title: 0, labels: [] }))] });
    await r.look();
    (r.pages[0] as FakePage).current = signal({ messenger: null, title: 2, labels: [] });
    await r.look();
    expect(r.asked).toEqual(['acc_1']);
    expect(unreadOf(signal({ messenger: 0, title: 7 }))).toBe(0);
    expect(unreadOf(signal({ messenger: null, title: 7 }))).toBe(7);
  });

  it('keeps asking, no sooner than the cloud says, until a read is queued or one starts', async () => {
    const r = rig({ answers: [{ queued: false, reason: 'TOO_SOON', retry_after_s: 9 }, { queued: false, reason: 'READ_PENDING', retry_after_s: 5 }, { queued: true }] });
    await r.look();
    r.page.current = signal({ messenger: 1 });
    await r.look(); // asked: too soon, 9 s
    await r.look(); // 3 s later
    await r.look(); // 6 s later
    expect(r.asked).toHaveLength(1);
    await r.look(); // 9 s later: asked again, a read is pending
    expect(r.asked).toHaveLength(2);
    expect(r.watcher.isPending('acc_1')).toBe(true);
    r.watcher.jobStarting('acc_1', 'SYNC_INBOX'); // that read starts: it will see the message
    expect(r.watcher.isPending('acc_1')).toBe(false);
    for (let i = 0; i < 4; i++) await r.look();
    expect(r.asked).toHaveLength(2);
  });

  it('a job that is not an inbox read does not meet the wish; after any job the watch starts from what the page then shows', async () => {
    const r = rig({ answers: [{ queued: false, reason: 'READ_PENDING', retry_after_s: 5 }, { queued: true }] });
    await r.look();
    r.page.current = signal({ messenger: 1 });
    await r.look();
    r.watcher.jobStarting('acc_1', 'SEND_REPLY');
    expect(r.watcher.isPending('acc_1')).toBe(true);
    r.page.current = signal({ path: '/marketplace/t/123/', messenger: 3, rows: 40 }); // where the job left the page
    await r.look(); // new starting point: the jump from 1 to 3 across a job is not a second message...
    await r.look(); // ...and the wish that was already there is asked again when its time comes
    expect(r.asked).toHaveLength(2);
    expect(r.watcher.isPending('acc_1')).toBe(false);
  });

  it('more rows on the same page are logged, and are a reason to ask only when that is switched on', async () => {
    const off = rig();
    await off.look();
    off.page.current = signal({ rows: 4 });
    await off.look();
    expect(off.asked).toEqual([]);
    expect(off.lines.find((l) => l.msg === 'inbox watch: the open page changed')?.fields).toMatchObject({ rows: [3, 4], rows_up: true, unread_up: false });
    const on = rig({ rowsTrigger: true });
    await on.look();
    on.page.current = signal({ rows: 4 });
    await on.look();
    expect(on.asked).toEqual(['acc_1']);
    on.page.current = signal({ path: '/somewhere/else', rows: 90 }); // another page: more rows mean nothing
    await on.look();
    expect(on.asked).toEqual(['acc_1']);
  });

  it('the cloud answering OFF, or not knowing the hint at all, quiets the watch; the look itself goes on', async () => {
    const r = rig({ answers: [{ queued: false, reason: 'OFF', retry_after_s: 600 }, new Error('404')] });
    await r.look();
    r.page.current = signal({ messenger: 1 });
    await r.look();
    expect(r.watcher.isPending('acc_1')).toBe(false);
    r.page.current = signal({ messenger: 2 });
    await r.look(); // a new rise, but the cloud asked for quiet for 10 minutes
    expect(r.asked).toHaveLength(1);
    r.clock.t += 600_000;
    await r.look();
    expect(r.asked).toHaveLength(2); // the error: quiet again
    expect(r.watcher.isPending('acc_1')).toBe(false);
  });

  it('never opens a closed browser, never looks at an extension page, and survives a page that does not answer', async () => {
    const closed = rig({ state: 'STOPPED' });
    await closed.look();
    expect(closed.page.evaluations).toBe(0);
    expect(closed.launches).toEqual([]);
    const ext = new FakePage(signal({ messenger: 5 }), 'chrome-extension://abc/panel.html');
    const real = new FakePage(signal());
    const r = rig({ pages: [ext, real] });
    await r.look();
    expect([ext.evaluations, real.evaluations]).toEqual([0, 1]);
    const broken = rig({ pages: [new FakePage(() => { throw new Error('page crashed'); })] });
    await broken.look();
    await broken.look();
    expect(broken.asked).toEqual([]);
    const junk = rig({ pages: [new FakePage(() => ({ path: 5, title: 'x' }))] });
    await junk.look();
    expect(junk.asked).toEqual([]);
  });

  it('logs numbers and Facebook\'s own button labels only', async () => {
    const r = rig();
    await r.look();
    r.page.current = signal({ messenger: 1, title: 1, labels: ['Messenger, 1 unread chat'] });
    await r.look();
    const text = JSON.stringify(r.lines);
    expect(text).toContain('"messenger":[0,1]');
    // #340 added which tab (role or shared), the kind of page (never its path), and whether it was visible and focused.
    expect(Object.keys(r.lines[0]!.fields).sort()).toEqual(['account_id', 'focus', 'labels', 'messenger', 'page', 'rows', 'rows_up', 'same_page', 'tab', 'title', 'unread_up', 'visible']);
    expect(r.lines[0]!.fields['tab']).toBe('shared');
    expect(r.lines[0]!.fields['page']).toBe('marketplace_inbox');
  });

  it('never logs the page\'s path: a buyer\'s profile opened during a take control is only "other" (review, PR #341)', async () => {
    const r = rig();
    await r.look();
    r.page.current = signal({ path: '/first.last.77', title: 1 });
    await r.look();
    const text = JSON.stringify(r.lines);
    expect(r.lines[0]!.fields['page']).toBe('other');
    expect(r.lines[0]!.fields['same_page']).toBe(false);
    expect(text).not.toContain('first.last');
  });

  it('a failed look keeps the count it compares with, so a message right after it is still seen (review, PR #341)', async () => {
    let fail = false;
    let current = signal({ messenger: 0 });
    const r = rig({ pages: [new FakePage(() => { if (fail) throw new Error('look timed out'); return current; })] });
    await r.look(); // baseline 0
    fail = true;
    await r.look(); // one look fails
    fail = false;
    current = signal({ messenger: 1 }); // a message arrives
    await r.look();
    expect(r.asked).toEqual(['acc_1']);
  });
});

describe('the kind of page, instead of its path (review, PR #341)', () => {
  it('names only a fixed set of Facebook pages; anything else is "other"', () => {
    expect(pageKind('/marketplace/inbox/')).toBe('marketplace_inbox');
    expect(pageKind('/marketplace/inbox')).toBe('marketplace_inbox');
    expect(pageKind('/marketplace/item/123456/')).toBe('marketplace');
    expect(pageKind('/marketplace/')).toBe('marketplace');
    expect(pageKind('/messages/t/987654/')).toBe('messages');
    expect(pageKind('/')).toBe('home');
    expect(pageKind('')).toBe('home');
    expect(pageKind('/first.last.77')).toBe('other');
    expect(pageKind('/marketplaceX/')).toBe('other');
    expect(pageKind('/profile.php')).toBe('other');
  });
});

describe('what counts as new (#340)', () => {
  it('a rise in the Messenger count is new (live 2026-12-06 08:37:07Z, two test messages: title 1→2, Messenger 0→1)', async () => {
    const r = rig();
    r.page.current = signal({ title: 1, messenger: 0, labels: ['Messenger'] });
    await r.look();
    r.page.current = signal({ title: 2, messenger: 1, labels: ['Messenger, 1 unread'] });
    await r.look();
    expect(r.asked).toEqual(['acc_1']);
    expect(r.lines.find((l) => l.msg === 'inbox watch: the open page changed')?.fields['unread_up']).toBe(true);
  });

  it('a rise in the tab title alone is not new (live 2026-12-06 18:36:38Z: title 2→3, Messenger 1→1, no message sent)', async () => {
    const r = rig();
    r.page.current = signal({ title: 2, messenger: 1, labels: ['Messenger, 1 unread'] });
    await r.look();
    r.page.current = signal({ title: 3, messenger: 1, labels: ['Messenger, 1 unread'] });
    await r.look();
    expect(r.asked).toEqual([]);
    expect(r.lines.find((l) => l.msg === 'inbox watch: the open page changed')?.fields['unread_up']).toBe(false);
  });

  it('without a Messenger button the tab title is the count', async () => {
    const r = rig();
    r.page.current = signal({ title: 2, messenger: null, labels: [] });
    await r.look();
    r.page.current = signal({ title: 3, messenger: null, labels: [] });
    await r.look();
    expect(r.asked).toEqual(['acc_1']);
  });
});

describe('what the page script reads', () => {
  it('keeps only whole numbers, a path and short labels', () => {
    expect(parseSignal({ path: '/x', title: 2, messenger: null, rows: 9, labels: ['Messenger', 5, 'y'.repeat(200)] })).toEqual({ path: '/x', title: 2, messenger: null, rows: 9, labels: ['Messenger', 'y'.repeat(60)] });
    for (const bad of [null, 'x', { path: '/x', title: -1, messenger: 0, rows: 0 }, { path: '/x', title: 1.5, messenger: 0, rows: 0 }, { path: '/x', title: 1, messenger: 'many', rows: 0 }]) {
      expect(parseSignal(bad)).toBeNull();
    }
  });

  it('on a real browser: the title count, the Messenger count from its label or its badge, and the rows; nothing of the messages', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const html = (title: string, button: string, rows: number) =>
        `<title>${title}</title><div role="banner">${button}</div><div role="main">${'<div role="row">SECRET BUYER WORDS</div>'.repeat(rows)}</div>`;
      await page.setContent(html('(3) Marketplace | Facebook', '<a aria-label="Messenger, 2 unread chats" href="#">m</a>', 4));
      expect(parseSignal(await page.evaluate(SIGNAL_SCRIPT))).toMatchObject({ title: 3, messenger: 2, rows: 4, labels: ['Messenger, 2 unread chats'] });
      await page.setContent(html('Marketplace | Facebook', '<div><a aria-label="Messenger" href="#">m</a><span>12</span></div>', 0));
      expect(parseSignal(await page.evaluate(SIGNAL_SCRIPT))).toMatchObject({ title: 0, messenger: 12, rows: 0 });
      await page.setContent(html('Marketplace', '<div><a aria-label="Messenger" href="#">m</a></div>', 1));
      expect(parseSignal(await page.evaluate(SIGNAL_SCRIPT))).toMatchObject({ messenger: 0 });
      await page.setContent(html('(20+) Facebook', '<a aria-label="Notifications" href="#">n</a>', 2));
      const none = await page.evaluate(SIGNAL_SCRIPT);
      expect(parseSignal(none)).toMatchObject({ title: 20, messenger: null, labels: [] });
      expect(JSON.stringify(none)).not.toContain('SECRET');
    } finally {
      await browser.close();
    }
  }, 60_000);
});
