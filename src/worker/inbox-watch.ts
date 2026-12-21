import type { BrowserContext, Page } from 'playwright';
import type { Logger } from '../shared/log.js';
import type { InboxHintAnswer } from '../shared/protocol.js';
import { logPopupRecord, probePopup } from './popup-probe.js';
import { roleForJob, rolePagesOf } from './browser.js';

/*
 * The inbox watch (D69, owner 2026-12-04: "we need to figure out how to have replies get sent instantly to the leads").
 *
 * A timer that reloads the Marketplace inbox every 30 seconds got a live account "Temporarily Blocked" (2026-12-04).
 * This does the opposite: it loads nothing. Between jobs it looks at what Facebook itself already shows on the
 * account's open page, the unread count in the tab title and on the Messenger button, the way a person glances at an
 * open tab. When that count goes up, it asks the cloud for one inbox read. The cloud decides (its limits, pauses and
 * switches), and the read is an ordinary SYNC_INBOX job.
 *
 * What a look does: one small script in the open tab that reads numbers already on the page. No navigation, no click,
 * no scroll, no request. It reads no message, no name and no listing; only counts and Facebook's own button labels
 * leave the page, and nothing is stored. It never opens a closed browser and never runs while a job, a sign-in or an
 * admin's take control has the account.
 *
 * UNVERIFIED until seen live: that Facebook updates these counts on an idle open page without a reload, and which of
 * them moves for a Marketplace message. Every change of the signal is logged (numbers only) so the first live message
 * shows it. A message in the conversation that is open on the page may raise no unread count at all; `rows` (the
 * number of rows in the page's main part) is collected for that case and is a trigger only when switched on.
 */

export interface InboxSignal {
  /** The page's path, to tell "the same page changed" from "a job went somewhere else". */
  path: string;
  /** The count in the tab title, "(3) Marketplace": 0 when the title has none. */
  title: number;
  /** The count on the Messenger button; null when no such button or no count on it was found. */
  messenger: number | null;
  /** Rows in the page's main part (conversation rows, message rows). A count, never their text. */
  rows: number;
  /** Facebook's own labels of the Messenger button(s), cut short: for learning the page, never buyer text. */
  labels: string[];
  /** Issue #340 (M2): whether the tab is the visible one, and whether it has the keyboard focus. Absent: not read. */
  visible?: boolean;
  focus?: boolean;
}

/** Runs in the page. Reads only; returns numbers and the Messenger button's own labels. */
export const SIGNAL_SCRIPT = `(() => {
  var title = 0;
  var m = /^\\((\\d+)\\+?\\)/.exec(document.title || '');
  if (m) title = Number(m[1]);
  var messenger = null;
  var labels = [];
  var els = document.querySelectorAll('[aria-label^="Messenger"]');
  for (var i = 0; i < els.length && i < 6; i++) {
    var label = String(els[i].getAttribute('aria-label') || '').slice(0, 60);
    if (labels.length < 3 && labels.indexOf(label) < 0) labels.push(label);
    var n = /(\\d+)/.exec(label);
    if (!n) {
      // the count drawn on the button: a short piece of text that is only digits
      var spans = (els[i].parentElement || els[i]).querySelectorAll('span');
      for (var j = 0; j < spans.length && j < 12; j++) {
        var t = String(spans[j].textContent || '').trim();
        if (/^\\d{1,3}\\+?$/.test(t)) { n = [t, t.replace('+', '')]; break; }
      }
    }
    if (n) { var v = Number(n[1]); if (messenger === null || v > messenger) messenger = v; }
  }
  if (messenger === null && els.length > 0) messenger = 0;
  var main = document.querySelector('[role="main"]');
  var rows = main ? main.querySelectorAll('[role="row"], [role="listitem"]').length : 0;
  var visible = document.visibilityState === 'visible';
  var focus = typeof document.hasFocus === 'function' ? document.hasFocus() : false;
  return { path: location.pathname, title: title, messenger: messenger, rows: rows, labels: labels, visible: visible, focus: focus };
})()`;

export function parseSignal(raw: unknown): InboxSignal | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100_000;
  if (typeof r['path'] !== 'string' || !num(r['title']) || !num(r['rows'])) return null;
  if (r['messenger'] !== null && !num(r['messenger'])) return null;
  const labels = Array.isArray(r['labels']) ? r['labels'].filter((l): l is string => typeof l === 'string').slice(0, 3).map((l) => l.slice(0, 60)) : [];
  return {
    path: r['path'].slice(0, 200),
    title: r['title'] as number,
    messenger: r['messenger'] as number | null,
    rows: r['rows'] as number,
    labels,
    ...(typeof r['visible'] === 'boolean' ? { visible: r['visible'] } : {}),
    ...(typeof r['focus'] === 'boolean' ? { focus: r['focus'] } : {}),
  };
}

/**
 * What a log line says about where a tab is: one of a fixed set of Facebook pages, never the path itself. A path can
 * name a person (a buyer's profile opened during a take control, `/first.last.77`), and the logger redacts by key name
 * only, so a path must not reach a log line (review, PR #341).
 */
export type PageKind = 'marketplace_inbox' | 'marketplace' | 'messages' | 'home' | 'other';
export function pageKind(path: string): PageKind {
  if (path === '' || path === '/') return 'home';
  if (/^\/marketplace\/inbox(\/|$)/.test(path)) return 'marketplace_inbox';
  if (/^\/marketplace(\/|$)/.test(path)) return 'marketplace';
  if (/^\/messages(\/|$)/.test(path)) return 'messages';
  return 'other';
}

/** The unread count a look goes by: the Messenger button's when it has one, else the tab title's. */
export const unreadOf = (s: InboxSignal): number => s.messenger ?? s.title;

/**
 * Whether something new came in between two looks: the count unreadOf goes by (the Messenger button's, else the tab
 * title's) went up. A rise in the tab title alone does not count while the page has a Messenger button: the title also
 * counts Facebook notifications. Seen live 2026-12-06 (#340, the parked Marketplace inbox page, times UTC): two test
 * messages at 08:37:07Z gave title 1→2 and Messenger 0→1; at 18:36:38Z the title went 2→3 with Messenger 1→1 and no
 * message had been sent. In `on` mode a rise asks the cloud for a read, so a notification must not count.
 */
export const rose = (before: InboxSignal, now: InboxSignal): boolean => unreadOf(now) > unreadOf(before);

export interface InboxWatchDeps {
  /** state and openContext only: nothing here can launch a browser. */
  browsers: { state(accountId: string): string; openContext(accountId: string): BrowserContext | null };
  client: { inboxHint(accountId: string): Promise<InboxHintAnswer> };
  logger: Logger;
  now?: () => number;
}

export interface InboxWatchOptions {
  /** How often one account's page is looked at. */
  watchMs?: number;
  /** Also ask for a read when the page's row count grows on the same page (a message in the open conversation). */
  rowsTrigger?: boolean;
  /** How long one look may take before it is given up. */
  lookTimeoutMs?: number;
  /**
   * Once per account after the worker starts: open the Messenger panel on the idle page, write its structure to the
   * log and close it (src/worker/popup-probe.ts). Off unless asked for (META_LISTER_POPUP_PROBE=once).
   */
  popupProbe?: boolean;
  /**
   * Issue #340 (M2), META_LISTER_INBOX_WATCH=observe: look and log only. The cloud is never asked for a read, so the
   * signal can be measured against controlled messages without adding a single read.
   */
  observeOnly?: boolean;
  /** How often a health line per watched account is logged (looks, failures, time since the last change). */
  healthMs?: number;
}

/** Which tab a signal came from: the one shared tab, or a role tab when the account has separate tabs (#340). */
type TabKey = 'shared' | 'listing' | 'inbox';

interface Watched {
  signals: Map<TabKey, InboxSignal>;
  lookedAt: number;
  /** A count went up and no inbox read has started since. */
  pending: boolean;
  askAt: number;
  looking: boolean;
  /** For the health line: looks and failed looks since the last one, the last change, the tabs the last look saw. */
  looks: number;
  failed: number;
  changedAt: number | null;
  healthAt: number;
  seen: { tab: TabKey; visible: boolean | null }[];
}

const DEFAULT_WATCH_MS = 3_000;
const DEFAULT_HEALTH_MS = 5 * 60_000;
/** After the cloud says it has no hints (OFF, an older cloud) or an error: ask again this much later. */
const LONG_RETRY_MS = 10 * 60_000;

function openPage(context: BrowserContext): Page | null {
  return context.pages().find((p) => !p.isClosed() && !p.url().startsWith('chrome-extension://')) ?? null;
}

/** The tabs a look reads: both role tabs that exist when the account has separate tabs (#340), else the one tab. */
function tabsToWatch(context: BrowserContext): [TabKey, Page][] {
  const roles = rolePagesOf(context);
  if (!roles) {
    const page = openPage(context);
    return page ? [['shared', page]] : [];
  }
  const out: [TabKey, Page][] = [];
  if (roles.inbox) out.push(['inbox', roles.inbox]);
  if (roles.listing) out.push(['listing', roles.listing]);
  return out;
}

export class InboxWatcher {
  private readonly accounts = new Map<string, Watched>();
  private readonly probed = new Set<string>();
  private readonly now: () => number;
  private readonly watchMs: number;

  constructor(
    private readonly deps: InboxWatchDeps,
    private readonly opts: InboxWatchOptions = {},
  ) {
    this.now = deps.now ?? (() => Date.now());
    this.watchMs = opts.watchMs ?? DEFAULT_WATCH_MS;
  }

  private entry(accountId: string): Watched {
    let w = this.accounts.get(accountId);
    if (!w) {
      w = { signals: new Map(), lookedAt: Number.NEGATIVE_INFINITY, pending: false, askAt: 0, looking: false, looks: 0, failed: 0, changedAt: null, healthAt: this.now(), seen: [] };
      this.accounts.set(accountId, w);
    }
    return w;
  }

  /** Whether a count went up for this account and no read has started since (for tests and the log). */
  isPending(accountId: string): boolean {
    return this.accounts.get(accountId)?.pending === true;
  }

  /**
   * An inbox read is starting for the account: it will see whatever raised the count, so the wish for one is met. Any
   * other job only means the page is about to change: the next look starts from what it then shows.
   */
  jobStarting(accountId: string, kind: string, payload?: unknown): void {
    const w = this.entry(accountId);
    if (kind === 'SYNC_INBOX') w.pending = false;
    // The shared tab and the job's own role tab are about to change. The other role tab is left alone (#340): a
    // listing job does not touch the inbox tab, so a message that arrives meanwhile still shows as a rise afterwards.
    // The payload routes a VERIFY_OPERATION the way the executor does (the check of a sent reply works in the inbox tab).
    w.signals.delete('shared');
    w.signals.delete(kind === 'POPUP_PROBE' || kind === 'INBOX_PARK' ? 'inbox' : roleForJob(kind, payload));
  }

  /** Looks at the idle accounts whose turn it is. Never throws; a look that fails is simply tried again next time. */
  async look(idleAccountIds: readonly string[]): Promise<void> {
    await Promise.all(idleAccountIds.map((id) => this.lookAt(id).catch(() => undefined)));
  }

  private async lookAt(accountId: string): Promise<void> {
    const w = this.entry(accountId);
    const now = this.now();
    if (w.looking || now - w.lookedAt < this.watchMs) return;
    w.looking = true;
    w.lookedAt = now;
    try {
      const context = this.deps.browsers.state(accountId) === 'RUNNING' ? this.deps.browsers.openContext(accountId) : null;
      const targets = context ? tabsToWatch(context) : [];
      const keys = new Set(targets.map(([key]) => key));
      for (const key of [...w.signals.keys()]) if (!keys.has(key)) w.signals.delete(key); // a closed tab starts over
      if (targets.length === 0) return;
      w.looks += 1;
      const seen: Watched['seen'] = [];
      for (const [key, page] of targets) {
        const signal = parseSignal(await withTimeout(page.evaluate(SIGNAL_SCRIPT).catch(() => null), this.opts.lookTimeoutMs ?? 2_000));
        if (!signal) {
          // The count it compares with is kept (as before #340): a message that arrives right after one failed look
          // still shows as a rise. A closed tab starts over through the `keys` check above.
          w.failed += 1;
          continue;
        }
        seen.push({ tab: key, visible: signal.visible ?? null });
        if (this.opts.popupProbe === true && !this.probed.has(accountId) && key !== 'listing') {
          this.probed.add(accountId); // once, whatever it finds
          logPopupRecord(this.deps.logger, accountId, await probePopup(page));
          return;
        }
        const before = w.signals.get(key);
        w.signals.set(key, signal);
        if (before) this.compare(accountId, key, w, before, signal);
      }
      w.seen = seen;
      if (!this.opts.observeOnly && w.pending && this.now() >= w.askAt) await this.ask(accountId, w);
    } finally {
      w.looking = false;
      this.health(accountId, w);
    }
  }

  /** One line per account every few minutes, so a listener that stopped looking shows in the log. Numbers only. */
  private health(accountId: string, w: Watched): void {
    const now = this.now();
    if (now - w.healthAt < (this.opts.healthMs ?? DEFAULT_HEALTH_MS)) return;
    this.deps.logger.log('info', 'inbox watch: health', {
      account_id: accountId,
      mode: this.opts.observeOnly ? 'observe' : 'on',
      looks: w.looks,
      failed: w.failed,
      since_change_s: w.changedAt === null ? null : Math.round((now - w.changedAt) / 1000),
      tabs: w.seen.map((s) => s.tab),
      visible: w.seen.filter((s) => s.visible === true).map((s) => s.tab),
      counts: Object.fromEntries([...w.signals].map(([key, s]) => [key, { title: s.title, messenger: s.messenger }])),
      // #374: the kind of page each tab is on (never the path), so a tab that drifted off the inbox shows.
      pages: Object.fromEntries([...w.signals].map(([key, s]) => [key, pageKind(s.path)])),
    });
    w.healthAt = now;
    w.looks = 0;
    w.failed = 0;
  }

  private compare(accountId: string, tab: TabKey, w: Watched, before: InboxSignal, now: InboxSignal): void {
    const changed =
      before.path !== now.path ||
      before.title !== now.title ||
      before.messenger !== now.messenger ||
      before.rows !== now.rows ||
      before.visible !== now.visible ||
      before.focus !== now.focus;
    if (!changed) return;
    w.changedAt = this.now();
    const up = rose(before, now);
    const rowsUp = before.path === now.path && now.rows > before.rows;
    // Numbers, the kind of page and Facebook's own button labels only: this line is how the page's behaviour is learned.
    this.deps.logger.log('info', 'inbox watch: the open page changed', {
      account_id: accountId,
      tab,
      page: pageKind(now.path),
      visible: [before.visible ?? null, now.visible ?? null],
      focus: [before.focus ?? null, now.focus ?? null],
      same_page: before.path === now.path,
      title: [before.title, now.title],
      messenger: [before.messenger, now.messenger],
      rows: [before.rows, now.rows],
      labels: now.labels,
      unread_up: up,
      rows_up: rowsUp,
    });
    // askAt is left alone: a cloud that asked for quiet (too soon, the hourly limit, hints off) is not asked earlier.
    if (up || (rowsUp && this.opts.rowsTrigger === true)) w.pending = true;
  }

  private async ask(accountId: string, w: Watched): Promise<void> {
    let answer: InboxHintAnswer;
    try {
      answer = await this.deps.client.inboxHint(accountId);
    } catch (err) {
      // An older cloud (404) or one that cannot be reached: the timed read still comes; ask again much later.
      w.pending = false;
      w.askAt = this.now() + LONG_RETRY_MS;
      this.deps.logger.log('warn', 'inbox watch: the cloud did not take the hint', { account_id: accountId, error: err instanceof Error ? err.name : 'unknown' });
      return;
    }
    this.deps.logger.log('info', 'inbox watch: asked for an inbox read', { account_id: accountId, queued: answer.queued, ...(answer.reason ? { reason: answer.reason } : {}) });
    if (answer.queued) {
      w.pending = false;
      return;
    }
    if (answer.reason === 'OFF' || answer.reason === 'NOT_WATCHED' || answer.reason === 'PAUSED') w.pending = false; // not wanted now; a later rise asks again
    w.askAt = this.now() + (answer.retry_after_s ?? 30) * 1000;
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
