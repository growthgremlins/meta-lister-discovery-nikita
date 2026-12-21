import { setTimeout as sleep } from 'node:timers/promises';
import type { ElementHandle, Page } from 'playwright';
import type { Logger } from '../shared/log.js';
import { FACEBOOK_HOST } from '../shared/protocol.js';

/*
 * The pop-up probe (owner 2026-12-04: "lets stop using the page. lets only use popup").
 *
 * Reading and answering through Facebook's Messenger pop-up (the header button and its chats panel) needs the panel's
 * real structure, and nobody has recorded it: the reader knows only that the panel is a dialog labelled "Messenger"
 * with a grid and a tab list (seen live 2026-12-04). This looks once and writes down the structure, so the pop-up
 * reader is built on what Facebook shows and not on a guess.
 *
 * What it does on the account's open Facebook tab, once: one mouse click on the header's Messenger button, a few
 * read-only looks at the panel, one more click on the same button to close it. No page load, no typing, no chat is
 * opened, nothing is marked read by it (UNVERIFIED: whether opening the panel clears the header's unread count).
 * What leaves the page: roles, counts, link shapes with every digit replaced, the tabs' and the panel's own buttons'
 * labels (Facebook's words; a button inside a chat row is counted, never named). No name, no message, no listing.
 * It refuses a page that is not on Facebook itself (FACEBOOK_HOST), a login or checkpoint page, and a page with a password field.
 */

export interface PopupRecord {
  ok: boolean;
  /** Why not, when ok is false: not_facebook, blocked_page, no_button, button_ambiguous, panel_not_shown, page_error. */
  reason?: string;
  path_shape?: string;
  buttons?: { label: string; expanded: string | null }[];
  panel?: Record<string, unknown>;
  /** Every element that looked like the button: tag, role, place and size, the landmark it sits in. */
  candidates?: unknown;
  viewport?: unknown;
  /** After the one click on the panel's Marketplace row: where the page is and the panel's record again. */
  folder?: { clicked: boolean; path_shape?: string; panel?: Record<string, unknown> | null };
  /** Whether the panel was gone again after the closing click. */
  closed?: boolean;
}

/** Runs in the page. arg.mode: 'look' (the record so far) or 'button' (the header's one Messenger button, or null). */
export const POPUP_PROBE_SRC = String.raw`(function (arg) {
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/\s+/g, ' ').trim(); };
  var shape = function (s) { return clean(s).replace(/\d/g, '#').slice(0, 60); };
  var shown = function (el) {
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return false;
    var top = document.elementFromPoint(Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1), Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1));
    return !!top && (el.contains(top) || top.contains(el));
  };
  var path = location.pathname;
  var blocked = location.hostname !== ${JSON.stringify(FACEBOOK_HOST)} ? 'not_facebook'
    : (/^\/(login|checkpoint|two_step_verification|two_factor|auth_platform)(\/|$)/.test(path) || document.querySelector('input[type="password"]')) ? 'blocked_page' : null;
  // The header's button: labelled "Messenger" (a count may follow), outside every dialog and outside the main region.
  var buttons = [];
  var cands = document.querySelectorAll('[aria-label^="Messenger"]');
  for (var i = 0; i < cands.length; i++) {
    var c = cands[i];
    if (c.closest('[role="dialog"],[role="alertdialog"],[role="main"]')) continue;
    if (!(c.getAttribute('role') === 'button' || c.tagName === 'A' || c.tagName === 'BUTTON')) continue;
    if (!shown(c)) continue;
    buttons.push(c);
  }
  // Seen live 2026-12-05: the button is two nested elements with the same label. The outer one is the button.
  buttons = buttons.filter(function (x) { return !buttons.some(function (y) { return y !== x && y.contains(x); }); });
  // Seen live 2026-12-05: two such elements that are not nested. The header's is the one inside the banner.
  var all = buttons;
  var inBanner = buttons.filter(function (x) { return !!x.closest('[role="banner"]'); });
  if (buttons.length > 1 && inBanner.length === 1) buttons = inBanner;
  // Seen live 2026-12-05: the 40 px icon and, on its corner, its 19 px count badge, both a button with the same label.
  // The icon is the button: the one candidate that every other candidate touches and that is at least twice their size.
  if (buttons.length > 1) {
    var rects = buttons.map(function (x) { return x.getBoundingClientRect(); });
    var big = 0;
    for (var bi = 1; bi < rects.length; bi++) if (rects[bi].width * rects[bi].height > rects[big].width * rects[big].height) big = bi;
    var badgeOnly = true;
    for (var bj = 0; bj < rects.length; bj++) {
      if (bj === big) continue;
      var touches = rects[bj].left < rects[big].right && rects[bj].right > rects[big].left && rects[bj].top < rects[big].bottom && rects[bj].bottom > rects[big].top;
      if (!touches || rects[bj].width * rects[bj].height * 2 > rects[big].width * rects[big].height) badgeOnly = false;
    }
    if (badgeOnly) buttons = [buttons[big]];
  }
  if (arg.mode === 'button') return blocked === null && buttons.length === 1 ? buttons[0] : null;
  var out = { blocked: blocked, path_shape: shape(path), buttons: [], panel: null, candidates: [], viewport: null };
  for (var b = 0; b < buttons.length && b < 4; b++) out.buttons.push({ label: clean(buttons[b].getAttribute('aria-label')).slice(0, 60), expanded: buttons[b].getAttribute('aria-expanded') });
  out.candidates = [];
  for (var cb = 0; cb < all.length && cb < 4; cb++) {
    var cr = all[cb].getBoundingClientRect();
    var near = all[cb].closest('[role="banner"],[role="navigation"],[role="complementary"],[role="region"],[role="contentinfo"]');
    out.candidates.push({ tag: all[cb].tagName.toLowerCase(), role: all[cb].getAttribute('role'), x: Math.round(cr.left), y: Math.round(cr.top), w: Math.round(cr.width), h: Math.round(cr.height),
      within: near ? near.getAttribute('role') : null, href_shape: all[cb].tagName === 'A' ? shape(all[cb].getAttribute('href')) : null, haspopup: all[cb].getAttribute('aria-haspopup'), picked: buttons.indexOf(all[cb]) >= 0 });
  }
  out.viewport = { w: window.innerWidth, h: window.innerHeight };
  var panel = null;
  var dialogs = document.querySelectorAll('[role="dialog"]');
  for (var d = 0; d < dialogs.length; d++) if (clean(dialogs[d].getAttribute('aria-label')).toLowerCase() === 'messenger') { panel = dialogs[d]; break; }
  if (arg.mode === 'marketplace') {
    // The one row of the shown panel whose first line is exactly "Marketplace" (seen live 2026-12-05: a button row
    // with no link, first in the list). Its button, or null.
    if (!panel || blocked !== null || !shown(panel)) return null;
    var found = [];
    var mr = panel.querySelectorAll('[role="row"]');
    for (var mi = 0; mi < mr.length; mi++) {
      var ml = mr[mi].querySelector('span[dir="auto"]');
      if (ml && clean(ml.textContent) === 'Marketplace' && !mr[mi].querySelector('a[href]')) found.push(mr[mi]);
    }
    if (found.length !== 1) return null;
    return found[0].querySelector('[role="button"]') || found[0];
  }
  if (!panel || blocked !== null) return out;
  var count = function (root, sel) { return root.querySelectorAll(sel).length; };
  var tabs = [];
  var ts = panel.querySelectorAll('[role="tab"]');
  for (var t = 0; t < ts.length && t < 10; t++) tabs.push({ label: clean(ts[t].textContent).slice(0, 40), selected: ts[t].getAttribute('aria-selected') === 'true' });
  // The panel's own controls: buttons and links that sit in no row, no grid cell and no list item (those belong to a chat).
  var controls = [];
  var cs = panel.querySelectorAll('[role="button"][aria-label],button[aria-label],a[aria-label]');
  for (var k = 0; k < cs.length && controls.length < 15; k++) {
    if (cs[k].closest('[role="row"],[role="gridcell"],[role="listitem"],[role="option"]')) continue;
    controls.push({ label: clean(cs[k].getAttribute('aria-label')).slice(0, 40), tag: cs[k].tagName.toLowerCase(), href_shape: cs[k].tagName === 'A' ? shape(cs[k].getAttribute('href')) : null });
  }
  var rows = [];
  // With two grids (seen live 2026-12-05: the Marketplace list opens as a second grid in the panel), the rows
  // recorded are the last grid's; the count below is still every row of the panel.
  var grids = panel.querySelectorAll('[role="grid"]');
  var allRows = panel.querySelectorAll('[role="row"]').length;
  var rs = (grids.length > 1 ? grids[grids.length - 1] : panel).querySelectorAll('[role="row"]');
  for (var r = 0; r < rs.length && r < 12; r++) {
    var row = rs[r];
    var lines = [];
    var ls = row.querySelectorAll('span[dir="auto"]');
    for (var j = 0; j < ls.length; j++) { var up = ls[j].parentElement ? ls[j].parentElement.closest('span[dir="auto"]') : null; if (!(up && row.contains(up))) lines.push(clean(ls[j].textContent)); }
    var first = lines.length > 0 ? lines[0] : '';
    var hrefs = [];
    var as = row.querySelectorAll('a[href]');
    for (var a = 0; a < as.length && a < 3; a++) hrefs.push(shape(as[a].getAttribute('href')));
    var labelled = row.querySelectorAll('[aria-label]');
    var unread = false;
    for (var u = 0; u < labelled.length; u++) if (/unread/i.test(labelled[u].getAttribute('aria-label') || '')) unread = true;
    rows.push({
      lines: lines.length,
      first_has_separator: first.indexOf(' · ') >= 0,
      first_is_marketplace: first === 'Marketplace',
      link_shapes: hrefs,
      links: as.length,
      buttons: count(row, '[role="button"],button'),
      menus: count(row, '[aria-haspopup]'),
      gridcells: count(row, '[role="gridcell"]'),
      images: count(row, 'img,svg image'),
      unread_label: unread,
      row_label: row.hasAttribute('aria-label'),
      separators_in_first: first.split(' · ').length - 1,
      line_lengths: lines.slice(0, 5).map(function (x) { return x.length; }),
      bold_first: (function () { var f = row.querySelector('span[dir="auto"]'); if (!f) return null; var w = parseInt(getComputedStyle(f).fontWeight, 10); return isNaN(w) ? null : w; })(),
      aria_labels: labelled.length,
    });
  }
  out.panel = {
    shown: shown(panel),
    grids: count(panel, '[role="grid"]'), tablists: count(panel, '[role="tablist"]'), rows: allRows, rows_recorded_from_last_grid: grids.length > 1 ? rs.length : null,
    lists: count(panel, '[role="list"]'), listitems: count(panel, '[role="listitem"]'), options: count(panel, '[role="option"]'),
    thread_links: count(panel, 'a[href*="/messages/t/"]'), marketplace_links: count(panel, 'a[href*="marketplace"]'),
    search_fields: count(panel, 'input,[role="combobox"],[role="searchbox"]'),
    tabs: tabs, controls: controls, row_shapes: rows,
    chat_boxes_on_page: count(document, '[aria-label^="Conversation titled "]'),
    headings: count(panel, '[role="heading"],h1,h2,h3'),
    back_buttons: (function () { var n = 0, bs = panel.querySelectorAll('[aria-label]'); for (var x = 0; x < bs.length; x++) if (/^back\b/i.test(clean(bs[x].getAttribute('aria-label')))) n++; return n; })(),
    dialogs_on_page: count(document, '[role="dialog"]'),
  };
  return out;
})`;

const expr = (arg: Record<string, unknown>) => `${POPUP_PROBE_SRC}(${JSON.stringify(arg)})`;

async function look(page: Page): Promise<Record<string, unknown> | null> {
  try {
    const v = await page.evaluate(expr({ mode: 'look' }));
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function clickButton(page: Page, clickTimeoutMs: number, mode: 'button' | 'marketplace' = 'button'): Promise<boolean> {
  let handle;
  try {
    handle = await page.evaluateHandle(expr({ mode }));
  } catch {
    return false;
  }
  const el = handle.asElement() as ElementHandle<Element> | null;
  try {
    if (!el) return false;
    await el.click({ timeout: clickTimeoutMs });
    return true;
  } catch {
    return false;
  } finally {
    handle.dispose().catch(() => undefined);
  }
}

const panelShown = (v: Record<string, unknown> | null): boolean => (v?.['panel'] as Record<string, unknown> | null | undefined)?.['shown'] === true;

/** Opens the Messenger panel on `page` once, records its structure and closes it again. Never throws. */
export async function probePopup(page: Page, opts: { waitMs?: number; pollMs?: number; clickTimeoutMs?: number; marketplace?: boolean } = {}): Promise<PopupRecord> {
  const waitMs = opts.waitMs ?? 6_000;
  const pollMs = opts.pollMs ?? 300;
  const clickTimeoutMs = opts.clickTimeoutMs ?? 3_000;
  const first = await look(page);
  if (!first) return { ok: false, reason: 'page_error' };
  const base = { path_shape: String(first['path_shape'] ?? ''), buttons: (first['buttons'] ?? []) as PopupRecord['buttons'], candidates: first['candidates'], viewport: first['viewport'] };
  if (first['blocked']) return { ok: false, reason: String(first['blocked']), path_shape: base.path_shape };
  const count = base.buttons?.length ?? 0;
  if (count !== 1) return { ok: false, reason: count === 0 ? 'no_button' : 'button_ambiguous', ...base };
  let opened = false;
  let last = first;
  if (!panelShown(first)) {
    if (!(await clickButton(page, clickTimeoutMs))) return { ok: false, reason: 'no_button', ...base };
    opened = true;
  }
  // The panel fills in after it opens: look until two looks agree, or the wait is over.
  const deadline = Date.now() + waitMs;
  let key: string | null = null;
  for (;;) {
    const v = await look(page);
    if (v) {
      last = v;
      const k = JSON.stringify(v['panel']);
      if (panelShown(v) && k === key) break;
      key = k;
    }
    if (Date.now() + pollMs > deadline) break;
    await sleep(pollMs);
  }
  const panel = (last['panel'] ?? undefined) as Record<string, unknown> | undefined;
  // Step 2: one click on the panel's Marketplace row, and what the page shows after it (the same record again).
  let folder: PopupRecord['folder'];
  if (opts.marketplace === true && panelShown(last)) {
    if (!(await clickButton(page, clickTimeoutMs, 'marketplace'))) folder = { clicked: false };
    else {
      const until = Date.now() + waitMs;
      let fkey: string | null = null;
      let after: Record<string, unknown> | null = null;
      for (;;) {
        const v = await look(page);
        if (v) {
          after = v;
          const k = JSON.stringify([v['path_shape'], v['panel']]);
          if (k === fkey) break;
          fkey = k;
        }
        if (Date.now() + pollMs > until) break;
        await sleep(pollMs);
      }
      folder = { clicked: true, path_shape: String(after?.['path_shape'] ?? ''), panel: (after?.['panel'] ?? null) as Record<string, unknown> | null };
      if (after) last = after;
    }
  }
  let closed: boolean | undefined;
  if (opened && panelShown(last)) {
    // The same button closes it again. One click, never repeated.
    await clickButton(page, clickTimeoutMs);
    await sleep(Math.min(pollMs * 2, 1_000));
    closed = !panelShown(await look(page));
  }
  if (!panelShown(last) && !folder) return { ok: false, reason: 'panel_not_shown', ...base, ...(panel ? { panel } : {}), ...(closed !== undefined ? { closed } : {}) };
  return { ok: true, ...base, ...(panel ? { panel } : {}), ...(folder ? { folder } : {}), ...(closed !== undefined ? { closed } : {}) };
}

/** Writes the record to the worker's log (numbers, roles and Facebook's own control words only). */
export function logPopupRecord(logger: Logger, accountId: string, record: PopupRecord): void {
  logger.log('info', 'popup probe: the Messenger panel', { account_id: accountId, record: JSON.stringify(record).slice(0, 14_000) });
}
