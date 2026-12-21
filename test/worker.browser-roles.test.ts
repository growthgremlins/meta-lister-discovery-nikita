import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Logger } from '../src/shared/log.js';
import { BrowserSupervisor, frontPageOf, parseInboxTabSetting, roleForJob, rolePagesOf } from '../src/worker/browser.js';
import { InboxWatcher } from '../src/worker/inbox-watch.js';
import { UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { WorkerRunner } from '../src/worker/runner.js';

/*
 * Issue #340 (Messenger M1/M2): one persistent profile per salesperson, two tabs with explicit roles. Real headless
 * Chromium with throwaway profiles and data: pages only (tests never reach Facebook). What live Facebook does in a
 * background tab is UNVERIFIED here; that is what the observation on the pilot account measures.
 */

const page = (title: string) => `data:text/html,<title>${encodeURIComponent(title)}</title><div role="main"></div>`;

describe('META_LISTER_INBOX_TAB and the job-to-tab rule', () => {
  it('parses off, all and account ids, and refuses anything else', () => {
    for (const off of [undefined, '', 'off', 'OFF', '0', 'false', 'disabled']) expect(parseInboxTabSetting(off)('acc_1')).toBe(false);
    expect(parseInboxTabSetting('all')('acc_any')).toBe(true);
    const some = parseInboxTabSetting(' acc_fdrb1, acc_other2 ');
    expect([some('acc_fdrb1'), some('acc_other2'), some('acc_third3')]).toEqual([true, true, false]);
    expect(() => parseInboxTabSetting('acc_ok1,../etc')).toThrow(/META_LISTER_INBOX_TAB/);
    expect(() => parseInboxTabSetting(',')).toThrow(/META_LISTER_INBOX_TAB/);
  });

  it('sends inbox reads, replies and reply checks to the inbox tab, everything else to the listing tab', () => {
    expect(roleForJob('SYNC_INBOX')).toBe('inbox');
    expect(roleForJob('SEND_REPLY')).toBe('inbox');
    expect(roleForJob('VERIFY_OPERATION', { target_kind: 'SEND_REPLY' })).toBe('inbox');
    expect(roleForJob('VERIFY_OPERATION', { target_kind: 'CREATE_LISTING' })).toBe('listing');
    for (const kind of ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'CHECK_SESSION', 'SAVE_LISTING', 'JOIN_GROUP']) expect(roleForJob(kind)).toBe('listing');
  });
});

describe('role tabs in one persistent browser', () => {
  let profiles: string;
  let browsers: BrowserSupervisor;
  const SHARED = 'acc_shared1';
  const SPLIT = 'acc_split1';

  beforeAll(() => {
    profiles = mkdtempSync(path.join(tmpdir(), 'meta-lister-roles-'));
    browsers = new BrowserSupervisor(profiles, { headless: true, guard: new UnsafeDevelopmentProfileGuard(), separateInboxTab: (id) => id === SPLIT });
  });
  afterEach(async () => {
    await browsers.close(SHARED);
    await browsers.close(SPLIT);
  });
  afterAll(async () => {
    await browsers?.closeAll();
    if (profiles) rmSync(profiles, { recursive: true, force: true });
  });

  it('off: every role gets the one shared tab, as before', async () => {
    const context = await browsers.context(SHARED, { provision: true });
    const listing = await browsers.page(SHARED, 'listing');
    expect(await browsers.page(SHARED, 'inbox')).toBe(listing);
    expect(await browsers.page(SHARED)).toBe(listing);
    expect(context.pages()).toHaveLength(1);
    expect(rolePagesOf(context)).toBeNull();
    expect(browsers.rolePages(SHARED)).toBeNull();
  });

  it('on: two tabs that do not follow each other, and no third however often they are asked for', async () => {
    const context = await browsers.context(SPLIT, { provision: true });
    expect(browsers.rolePages(SPLIT)).toEqual({}); // looking creates nothing
    expect(context.pages()).toHaveLength(1);
    const listing = await browsers.page(SPLIT, 'listing');
    const inbox = await browsers.page(SPLIT, 'inbox');
    expect(inbox).not.toBe(listing);
    await listing.goto(page('listing work'));
    await inbox.goto(page('(0) Marketplace inbox'));
    await listing.goto(page('more listing work'));
    expect(await inbox.title()).toBe('(0) Marketplace inbox');
    await inbox.goto(page('(1) Marketplace inbox'));
    expect(await listing.title()).toBe('more listing work');
    for (let i = 0; i < 20; i++) {
      expect(await browsers.page(SPLIT, i % 2 ? 'inbox' : 'listing')).toBe(i % 2 ? inbox : listing);
      expect(frontPageOf(context)).toBe(i % 2 ? inbox : listing);
    }
    expect(context.pages()).toHaveLength(2);
    expect(browsers.rolePages(SPLIT)).toEqual({ listing, inbox });
  });

  it('a closed inbox tab comes back once, and never as a tab other work opened', async () => {
    const context = await browsers.context(SPLIT, { provision: true });
    const listing = await browsers.page(SPLIT, 'listing');
    const inbox = await browsers.page(SPLIT, 'inbox');
    const helper = await context.newPage(); // like the Store UI's temporary helper tab
    await helper.goto(page('helper'));
    await inbox.close();
    expect(browsers.rolePages(SPLIT)).toEqual({ listing });
    const again = await browsers.page(SPLIT, 'inbox');
    expect(again).not.toBe(helper);
    expect(again).not.toBe(listing);
    expect(await browsers.page(SPLIT, 'inbox')).toBe(again);
    expect(context.pages()).toHaveLength(3); // listing, helper, the one new inbox tab
    await listing.close();
    const listing2 = await browsers.page(SPLIT, 'listing'); // the listing role may take the free helper tab
    expect(listing2).not.toBe(again);
    expect(context.pages()).toHaveLength(2);
  });

  it('a restarted browser starts with no remembered tabs and builds the same two again', async () => {
    await browsers.page(SPLIT, 'inbox');
    await browsers.close(SPLIT);
    const context = await browsers.context(SPLIT);
    expect(browsers.rolePages(SPLIT)).toEqual({});
    const inbox = await browsers.page(SPLIT, 'inbox'); // a fresh browser's empty first tab
    const listing = await browsers.page(SPLIT, 'listing');
    expect(inbox).not.toBe(listing);
    expect(context.pages()).toHaveLength(2);
  });

  it('observe mode: the watch reads both role tabs, logs which tab moved, and never asks the cloud', async () => {
    const context = await browsers.context(SPLIT, { provision: true });
    const listing = await browsers.page(SPLIT, 'listing');
    const inbox = await browsers.page(SPLIT, 'inbox');
    await listing.goto(page('Facebook'));
    await inbox.goto(page('(0) Marketplace'));
    const lines: { msg: string; fields: Record<string, unknown> }[] = [];
    const logger = { log: (_l: string, msg: string, fields: Record<string, unknown> = {}) => void lines.push({ msg, fields }), child: () => logger } as unknown as Logger;
    const clock = { t: 1_000_000 };
    let asked = 0;
    const watcher = new InboxWatcher(
      { browsers, client: { inboxHint: async () => (asked++, { queued: true }) }, logger, now: () => clock.t },
      { observeOnly: true, healthMs: 60_000 },
    );
    const look = async () => {
      await watcher.look([SPLIT]);
      clock.t += 3_000;
    };
    await look();
    await inbox.evaluate(() => (document.title = '(1) Marketplace'));
    await look();
    const changed = lines.filter((l) => l.msg === 'inbox watch: the open page changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.fields).toMatchObject({ account_id: SPLIT, tab: 'inbox', title: [0, 1], unread_up: true });
    expect(changed[0]!.fields['visible']).toEqual([true, true]); // the inbox tab was brought to the front last
    expect(asked).toBe(0);
    expect(context.pages()).toHaveLength(2);
    clock.t += 60_000;
    await look();
    const health = lines.filter((l) => l.msg === 'inbox watch: health');
    expect(health).toHaveLength(1);
    expect(health[0]!.fields).toMatchObject({ account_id: SPLIT, mode: 'observe', failed: 0, counts: { inbox: { title: 1 }, listing: { title: 0 } } });
    expect((health[0]!.fields['tabs'] as string[]).sort()).toEqual(['inbox', 'listing']);
    // #374: each tab's kind of page, never its path.
    const pages = health[0]!.fields['pages'] as Record<string, string>;
    expect(Object.keys(pages).sort()).toEqual(['inbox', 'listing']);
    for (const kind of Object.values(pages)) expect(['marketplace_inbox', 'marketplace', 'messages', 'home', 'other']).toContain(kind);
  });

  it('the check of a sent reply leaves the listing tab\'s count alone; the check of a listing does not (review, PR #341)', async () => {
    await browsers.context(SPLIT, { provision: true });
    const listing = await browsers.page(SPLIT, 'listing');
    const inbox = await browsers.page(SPLIT, 'inbox');
    await listing.goto(page('(0) Facebook'));
    await inbox.goto(page('(0) Marketplace'));
    const lines: { msg: string; fields: Record<string, unknown> }[] = [];
    const logger = { log: (_l: string, msg: string, fields: Record<string, unknown> = {}) => void lines.push({ msg, fields }), child: () => logger } as unknown as Logger;
    const clock = { t: 1_000_000 };
    const watcher = new InboxWatcher({ browsers, client: { inboxHint: async () => ({ queued: true }) }, logger, now: () => clock.t }, { observeOnly: true });
    const look = async () => {
      await watcher.look([SPLIT]);
      clock.t += 3_000;
    };
    const listingChanges = () => lines.filter((l) => l.msg === 'inbox watch: the open page changed' && l.fields['tab'] === 'listing');
    await look(); // both baselines
    watcher.jobStarting(SPLIT, 'VERIFY_OPERATION', { target_kind: 'SEND_REPLY' }); // works in the inbox tab
    await listing.evaluate(() => (document.title = '(1) Facebook'));
    await look();
    expect(listingChanges()).toHaveLength(1); // the listing baseline survived, so the rise shows
    watcher.jobStarting(SPLIT, 'VERIFY_OPERATION', { target_kind: 'CREATE_LISTING' }); // works in the listing tab
    await listing.evaluate(() => (document.title = '(2) Facebook'));
    await look();
    expect(listingChanges()).toHaveLength(1); // its baseline was dropped: the look starts over, no change line
  });
});

describe('parking the inbox tab (runner)', () => {
  interface FakeTab {
    address: string;
    loads: string[];
  }
  function rig(o: { separate?: boolean; state?: 'RUNNING' | 'STOPPED'; inboxOn?: string; redirectTo?: string; pageReads?: unknown } = {}) {
    const inbox: FakeTab = { address: o.inboxOn ?? 'about:blank', loads: [] };
    const asks: string[] = [];
    let claims = 0;
    const lines: string[] = [];
    const fields: Record<string, Record<string, unknown>> = {};
    const tabPage = (t: FakeTab) => ({
      url: () => t.address,
      goto: async (u: string) => {
        t.loads.push(u);
        t.address = o.redirectTo ?? u;
      },
      evaluate: async () => o.pageReads ?? null,
      locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false }) }),
      isClosed: () => false,
    });
    const tabs = { listing: tabPage({ address: 'about:blank', loads: [] }), inbox: o.inboxOn ? tabPage(inbox) : undefined };
    const deps = {
      client: {
        heartbeat: async () => ({ accounts: [{ account_id: 'acc_p1', status: 'READY' }], enrollments: [] }),
        claim: async () => (claims++, { job: null }),
      },
      journal: { recover: () => [], unreported: () => [] },
      browsers: {
        state: () => o.state ?? 'RUNNING',
        separateTabs: () => o.separate ?? true,
        rolePages: () => ({ ...tabs, ...(tabs.inbox ? { inbox: tabs.inbox } : {}) }),
        page: async (_id: string, role: string) => {
          asks.push(role);
          if (role === 'inbox') tabs.inbox ??= tabPage(inbox);
          return role === 'inbox' ? tabs.inbox : tabs.listing;
        },
        closeAll: async () => undefined,
      },
      logger: {
        log: (_level: string, msg: string, f: Record<string, unknown> = {}) => {
          lines.push(msg);
          fields[msg] = f;
        },
        child: () => deps.logger,
      },
    };
    const runner = new WorkerRunner(deps as never, {
      pollMs: 10,
      heartbeatMs: 1,
      maxConcurrent: 1,
      agentVersion: 't',
      inboxPark: { url: 'https://www.facebook.com/marketplace/inbox/', minIntervalMs: 30 * 60_000 },
    });
    const internals = runner as unknown as { heartbeat(): Promise<void>; tick(): Promise<void>; running: Set<Promise<void>>; controlEnded(id: string): void };
    const tick = async () => {
      await internals.tick();
      await Promise.all([...internals.running]);
    };
    return { inbox, asks, lines, fields, tick, internals, claims: () => claims };
  }

  it('the parked line names the kind of page, never its path, wherever Facebook redirected (review, PR #341)', async () => {
    const r = rig({ redirectTo: 'https://www.facebook.com/first.last.77' });
    await r.internals.heartbeat();
    await r.tick();
    const parked = r.fields['inbox tab: parked']!;
    expect(parked).toMatchObject({ page: 'other', on_target: false });
    expect(JSON.stringify(parked)).not.toContain('first.last');
    expect(parked).not.toHaveProperty('path');
  });

  it('a block, challenge or sign-out seen on the parked page stops parking for the account until a restart (review, PR #341)', async () => {
    const r = rig({ pageReads: { path: '/checkpoint/', block: 'challenged', restricted: false } });
    await r.internals.heartbeat();
    await r.tick();
    expect(r.inbox.loads).toHaveLength(1);
    expect(r.lines).not.toContain('inbox tab: parked');
    expect(r.fields['inbox tab: Facebook refused the parked page; no more parking for this account until the worker restarts']).toMatchObject({ state: 'challenged' });
    // The tab is off Facebook's host again and the interval has passed: still no second load.
    (r.internals as unknown as { parkedAt: Map<string, number> }).parkedAt.set('acc_p1', 0);
    await r.tick();
    await r.tick();
    expect(r.inbox.loads).toHaveLength(1);
    expect(r.claims()).toBe(2);
  });

  it('makes sure of both tabs and loads the Marketplace inbox once, then not again within the interval', async () => {
    const r = rig();
    await r.internals.heartbeat();
    await r.tick();
    expect(r.asks).toEqual(['listing', 'inbox']); // the inbox tab is asked for last, so it ends in front
    expect(r.inbox.loads).toEqual(['https://www.facebook.com/marketplace/inbox/']);
    expect(r.lines).toContain('inbox tab: parked');
    expect(r.claims()).toBe(0); // the park held the account like a job
    await r.tick();
    await r.tick();
    expect(r.inbox.loads).toHaveLength(1);
    expect(r.claims()).toBe(2);
  });

  it('opens a stopped browser for it, but never reloads a tab that is already on the Marketplace inbox', async () => {
    const stopped = rig({ state: 'STOPPED' });
    await stopped.internals.heartbeat();
    await stopped.tick();
    expect(stopped.inbox.loads).toHaveLength(1);
    const onInbox = rig({ inboxOn: 'https://www.facebook.com/marketplace/inbox/' });
    await onInbox.internals.heartbeat();
    await onInbox.tick();
    expect(onInbox.asks).toEqual([]);
    expect(onInbox.inbox.loads).toEqual([]);
    expect(onInbox.claims()).toBe(1);
  });

  it('#374: a tab that drifted to another Facebook page is not reloaded without a take control (the inbox page is loaded once)', async () => {
    const r = rig({ inboxOn: 'https://www.facebook.com/first.last.77' });
    await r.internals.heartbeat();
    await r.tick();
    (r.internals as unknown as { parkedAt: Map<string, number> }).parkedAt.set('acc_p1', 0);
    await r.tick();
    expect(r.inbox.loads).toEqual([]);
    expect(r.claims()).toBe(2);
  });

  it('#374 (owner 2026-12-09): when a take control ends, the inbox tab goes back at the next idle moment, interval or not', async () => {
    const r = rig();
    await r.internals.heartbeat();
    await r.tick();
    expect(r.inbox.loads).toHaveLength(1);
    // Staff took control and left the tab on a profile, within the interval.
    r.inbox.address = 'https://www.facebook.com/first.last.77';
    r.internals.controlEnded('acc_p1');
    await r.tick();
    expect(r.inbox.loads).toHaveLength(2);
    expect(r.fields['inbox tab: parked']).toMatchObject({ page: 'marketplace_inbox', moved_back: true });
    // A take control that left the tab on the inbox loads nothing.
    r.internals.controlEnded('acc_p1');
    await r.tick();
    expect(r.inbox.loads).toHaveLength(2);
  });

  it('#374: a take control that ends with the tab off the inbox moves it back once; a Facebook redirect is not retried', async () => {
    const r = rig({ inboxOn: 'https://www.facebook.com/first.last.77', redirectTo: 'https://www.facebook.com/first.last.77' });
    await r.internals.heartbeat();
    r.internals.controlEnded('acc_p1');
    await r.tick();
    expect(r.inbox.loads).toHaveLength(1);
    expect(r.fields['inbox tab: parked']).toMatchObject({ page: 'other', on_target: false, moved_back: true, from: 'other' });
    expect(JSON.stringify(r.fields['inbox tab: parked'])).not.toContain('first.last');
    (r.internals as unknown as { parkedAt: Map<string, number> }).parkedAt.set('acc_p1', 0);
    await r.tick();
    await r.tick();
    expect(r.inbox.loads).toHaveLength(1);
  });

  it('does nothing for an account without separate tabs', async () => {
    const r = rig({ separate: false });
    await r.internals.heartbeat();
    await r.tick();
    expect(r.asks).toEqual([]);
    expect(r.claims()).toBe(1);
  });
});
