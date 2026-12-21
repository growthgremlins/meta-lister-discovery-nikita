import { setTimeout as sleep } from 'node:timers/promises';
import type { Page } from 'playwright';

/**
 * The Store-UI adapter's read-only Facebook page reader (D35): the seller's list (/marketplace/you/selling) and one
 * item page. It is a port of the bridge build's bridgePage.ts (DREIDAS/dreidas-market-lister, cycle3/pilot-build) so
 * the Store-UI operator checks a listing the same way the bridge pilot did: same paths, same restriction words, same
 * "one price, one title" card rule, same fail-closed answers. It only reads; it never clicks, types or navigates.
 *
 * Every selector, path and phrase here is UNVERIFIED against live Facebook (the bridge's were checked only against the
 * facebook-fake). An empty seller's list is read as "no listings" (owner decision D36, 2026-11-18) only when it stays
 * empty (no item link at all), on the selling page and unblocked, for the whole read window; the residual risk is a
 * duplicate listing if the real page renders its cards later than that window.
 *
 * Each call runs one in-page snapshot per poll and polls from Node. The snapshot is plain JavaScript source (no
 * bundler helpers can leak into the page), returns only paths, codes, titles, prices and the observed fields, and
 * nothing here logs or throws page text.
 */

export interface PageReadTiming {
  /** The longest a read waits for the page to render and hold still. */
  capMs: number;
  pollMs: number;
}

export const DEFAULT_PAGE_READ_TIMING: PageReadTiming = { capMs: 15_000, pollMs: 500 };

export const SELLING_PATH = '/marketplace/you/selling';

/** A page Facebook put in front of the one asked for. logged_out and challenged are session states; restricted is not. */
export type PageBlockState = 'logged_out' | 'challenged' | 'restricted';

export interface SellingCard {
  /**
   * The card's item-link id. Task str-10: null for a card without one (the selling page seen live on 2026-11-20 links
   * no item from its cards); such a card's id must come from elsewhere (the account's own profile page).
   */
  id: string | null;
  /**
   * An item-link card: its first text line that is not a price. A card without an item link: the nearest line before
   * its price that is no notice and no link. At most 300 characters.
   */
  title: string;
  price: number;
}

export type SellingRead =
  | { state: 'ok'; cards: SellingCard[] }
  | { state: PageBlockState }
  | { state: 'unavailable'; reason: 'wrong_page' | 'list_not_rendered' | 'page_error' };

/** Task str-10: the account's own Marketplace profile page, its item-link cards and how many item links it holds. */
export type ProfileRead =
  | { state: 'ok'; cards: SellingCard[]; links: number }
  | { state: PageBlockState }
  | { state: 'unavailable'; reason: 'wrong_page' | 'list_not_rendered' | 'page_error' };

export interface ItemObserved {
  year?: number;
  price_usd?: number;
  mileage?: number;
  make?: string;
  model?: string;
  description?: string;
}

export type ItemRead =
  | { state: 'ok'; observed: ItemObserved }
  | { state: PageBlockState }
  | { state: 'not_found' }
  | { state: 'unavailable'; reason: 'wrong_page' | 'item_not_rendered' | 'page_error' };

const LISTING_ID_RE = /^\d{5,30}$/;

/** Facebook's own words for a blocked account, a rate limit or a listing held back (the bridge's list, lower-cased, ’ as '). */
const RESTRICTION_PHRASES = [
  "You're temporarily blocked",
  'temporarily restricted',
  "You can't use this feature right now",
  'Limit reached',
  'going too fast',
  'We limit how often you can',
  'Your listing is pending review',
  "didn't follow our Commerce Policies",
  'Your account is restricted',
].map((p) => p.toLowerCase());

/**
 * One snapshot of the page. `arg` is { mode: 'selling' }, { mode: 'profile' } or { mode: 'item', id }.
 *
 * Selling and profile: the item-link cards (one per item id, the highest ancestor holding no other id, one price, its
 * first other line the title). Selling only (task str-10), a second card shape for the page seen live with no item
 * link: from each price line outside an item-link card, the highest ancestor inside the main region holding exactly
 * one price line; it is a card only if it also holds a "Listed on" line; its title is the nearest line before the price
 * that is not a notice ("Confirm your identity...", "Tip: ...") or a link to a non-item page; its id is the one item id
 * it links, else null. `priced` counts the price lines outside item-link cards (never "no listings" while one shows),
 * and `profiles` lists the distinct own-origin /marketplace/profile/<digits>/ paths of the main region. Plain JavaScript, evaluated as an
 * expression; keep it free of template interpolation and of anything a bundler would rewrite.
 */
const SNAPSHOT_SRC = String.raw`(function (arg) {
  var clean = function (s) { return (s == null ? '' : String(s)).replace(/ /g, ' ').replace(/\s+/g, ' ').trim(); };
  var path = location.pathname;
  var block = null;
  if (/^\/(checkpoint|two_step_verification|two_factor)(\/|$)/.test(path)) block = 'challenged';
  else if (path.indexOf('/login') === 0 || path === '/marketplace/' || path === '/marketplace/selling/') block = 'logged_out';
  else if (document.querySelector('input[type="password"]')) block = 'logged_out';
  var main = document.querySelector('[role="main"]');
  var root = main || document.body;
  var text = clean(root ? root.textContent : '').toLowerCase().replace(/[‘’]/g, "'");
  var restricted = false;
  for (var p = 0; p < arg.phrases.length; p++) if (text.indexOf(arg.phrases[p]) >= 0) restricted = true;
  var lines = function (r) {
    var out = [];
    var els = r.querySelectorAll('span[dir="auto"]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var outer = el.parentElement ? el.parentElement.closest('span[dir="auto"]') : null;
      if (outer && r.contains(outer)) continue;
      var t = clean(el.textContent);
      if (t) out.push(t);
    }
    return out;
  };
  var PRICE_RE = /^\$\s?(\d{1,3}(?:,\d{3})+|\d+)$/;
  var parsePrice = function (l) { var m = PRICE_RE.exec(l); return m ? Number(m[1].replace(/,/g, '')) : null; };
  if (arg.mode === 'selling' || arg.mode === 'profile') {
    var cards = [];
    var links = 0;
    var priced = 0;
    var profiles = [];
    if (block === null && !restricted && root) {
      var ITEM_HREF_RE = /\/marketplace\/item\/(\d{5,30})\//;
      var hrefId = function (a) { var m = ITEM_HREF_RE.exec(a.getAttribute('href') || ''); return m ? m[1] : null; };
      var holdsOther = function (el, id) {
        var as = el.querySelectorAll('a[href*="/marketplace/item/"]');
        for (var k = 0; k < as.length; k++) { var o = hrefId(as[k]); if (o !== null && o !== id) return true; }
        return false;
      };
      var seen = {};
      var itemRoots = [];
      var anchors = root.querySelectorAll('a[href*="/marketplace/item/"]');
      links = anchors.length;
      for (var i = 0; i < anchors.length; i++) {
        var id = hrefId(anchors[i]);
        if (id === null || seen[id]) continue;
        seen[id] = true;
        var card = anchors[i];
        var up = card.parentElement;
        while (up && up !== root && root.contains(up) && !holdsOther(up, id)) { card = up; up = up.parentElement; }
        var ls = lines(card);
        var prices = [];
        var rest = [];
        for (var j = 0; j < ls.length; j++) {
          var pr = parsePrice(ls[j]);
          if (pr === null) rest.push(ls[j]);
          else if (prices.indexOf(pr) < 0) prices.push(pr);
        }
        if (prices.length !== 1 || rest.length === 0) continue;
        itemRoots.push(card);
        cards.push({ id: id, title: rest[0].slice(0, 300), price: prices[0] });
      }
      if (arg.mode === 'selling') {
        var lineEls = function (r) {
          var out = [];
          var els = r.querySelectorAll('span[dir="auto"]');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            var outer = el.parentElement ? el.parentElement.closest('span[dir="auto"]') : null;
            if (outer && r.contains(outer)) continue;
            if (clean(el.textContent)) out.push(el);
          }
          return out;
        };
        var all = lineEls(root);
        var priceEls = [];
        for (var q = 0; q < all.length; q++) if (parsePrice(clean(all[q].textContent)) !== null) priceEls.push(all[q]);
        var priceLinesIn = function (el) { var n = 0; for (var k = 0; k < priceEls.length; k++) if (el.contains(priceEls[k])) n++; return n; };
        var inItemCard = function (el) { for (var k = 0; k < itemRoots.length; k++) if (itemRoots[k].contains(el)) return true; return false; };
        var NOTICE_RE = /^(confirm your identity|tip:)/i;
        var otherLink = function (el, top) {
          var a = el.closest('a[href]');
          return a !== null && top.contains(a) && (a.getAttribute('href') || '').indexOf('/marketplace/item/') < 0;
        };
        for (var e = 0; e < priceEls.length; e++) {
          var pe = priceEls[e];
          if (inItemCard(pe)) continue;
          priced++;
          var box = pe;
          var above = box.parentElement;
          while (above && above !== root && root.contains(above) && priceLinesIn(above) === 1) { box = above; above = above.parentElement; }
          var bl = lineEls(box);
          var at = bl.indexOf(pe);
          var listed = false;
          for (var b = 0; b < bl.length; b++) if (/listed on/i.test(clean(bl[b].textContent))) listed = true;
          if (!listed || at < 0) continue;
          var title = null;
          for (var t = at - 1; t >= 0 && title === null; t--) {
            var lt = clean(bl[t].textContent);
            if (NOTICE_RE.test(lt) || parsePrice(lt) !== null || otherLink(bl[t], box)) continue;
            title = lt;
          }
          if (title === null) continue;
          var ids = [];
          var bas = box.querySelectorAll('a[href*="/marketplace/item/"]');
          for (var c = 0; c < bas.length; c++) { var bid = hrefId(bas[c]); if (bid !== null && ids.indexOf(bid) < 0) ids.push(bid); }
          cards.push({ id: ids.length === 1 ? ids[0] : null, title: title.slice(0, 300), price: parsePrice(clean(pe.textContent)) });
        }
        var pas = root.querySelectorAll('a[href*="/marketplace/profile/"]');
        for (var f = 0; f < pas.length; f++) {
          var u = null;
          try { u = new URL(pas[f].getAttribute('href') || '', location.href); } catch (x) { u = null; }
          if (!u || u.origin !== location.origin) continue;
          var pm2 = /^\/marketplace\/profile\/(\d{1,30})\/?$/.exec(u.pathname);
          if (!pm2) continue;
          var pp = '/marketplace/profile/' + pm2[1] + '/';
          if (profiles.indexOf(pp) < 0) profiles.push(pp);
        }
      }
    }
    return { path: path, block: block, restricted: restricted, cards: cards, links: links, priced: priced, profiles: profiles };
  }
  var pm = /^\/marketplace\/item\/(\d{5,30})\/?$/.exec(path);
  var res = { path: path, block: block, restricted: restricted, pathId: pm ? pm[1] : null, gone: false, rendered: false, observed: {} };
  if (block !== null || restricted || res.pathId !== arg.id || !main) return res;
  if (/(this listing (is|has been) (no longer available|removed)|this content isn.t available|listing (isn.t|is not) available)/i.test(clean(main.textContent))) {
    res.gone = true;
    return res;
  }
  var h1 = main.querySelector('h1');
  if (!h1) return res;
  res.rendered = true;
  var ls2 = lines(main);
  var uniqueAfter = function (label) {
    var at = -1;
    for (var i = 0; i < ls2.length; i++) if (ls2[i] === label) { if (at >= 0) return null; at = i; }
    return at >= 0 && at + 1 < ls2.length ? ls2[at + 1] : null;
  };
  var distinct = function (f) {
    var vs = [];
    for (var i = 0; i < ls2.length; i++) { var v = f(ls2[i]); if (v !== null && vs.indexOf(v) < 0) vs.push(v); }
    return vs.length === 1 ? vs[0] : null;
  };
  var o = res.observed;
  var ym = /^(19[89]\d|20[0-2]\d|2030)\s/.exec(clean(h1.textContent));
  if (ym) o.year = Number(ym[1]);
  var price = distinct(parsePrice);
  if (price !== null) o.price_usd = price;
  var miles = distinct(function (l) { var m = /^Driven ([\d,]+) miles$/.exec(l); return m ? Number(m[1].replace(/,/g, '')) : null; });
  if (miles !== null) o.mileage = miles;
  var make = uniqueAfter('Make');
  if (make !== null) o.make = make;
  var model = uniqueAfter('Model');
  if (model !== null) o.model = model;
  if (ls2.indexOf('See more') < 0) {
    var d = uniqueAfter("Seller's description");
    // #374: the live page puts "See more" at the end of the text it cut short; a part of the text is not the description.
    if (d !== null && d.length <= 20000 && !/(^|\s|\.|\u2026)See more$/.test(d)) o.description = d;
  }
  return res;
})`;

interface SnapshotBase {
  path: string;
  block: 'logged_out' | 'challenged' | null;
  restricted: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The page's answer, shape-checked: anything unexpected counts as a failed snapshot, never as data. */
function base(v: unknown): SnapshotBase | null {
  if (!isObj(v) || typeof v['path'] !== 'string' || typeof v['restricted'] !== 'boolean') return null;
  const block = v['block'];
  if (block !== null && block !== 'logged_out' && block !== 'challenged') return null;
  return { path: v['path'], block, restricted: v['restricted'] };
}

function sellingCards(v: unknown): SellingCard[] | null {
  if (!isObj(v) || !Array.isArray(v['cards'])) return null;
  const cards: SellingCard[] = [];
  for (const c of v['cards'] as unknown[]) {
    if (!isObj(c)) return null;
    const { id, title, price } = c;
    if (id !== null && (typeof id !== 'string' || !LISTING_ID_RE.test(id))) return null;
    if (typeof title !== 'string' || title === '') return null;
    if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0) return null;
    cards.push({ id, title: title.slice(0, 300), price });
  }
  return cards;
}

function itemObserved(v: unknown): ItemObserved | null {
  if (!isObj(v) || !isObj(v['observed'])) return null;
  const o = v['observed'];
  const out: ItemObserved = {};
  for (const k of ['year', 'price_usd', 'mileage'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'number' || !Number.isSafeInteger(o[k]) || (o[k] as number) < 0) return null;
    out[k] = o[k] as number;
  }
  for (const k of ['make', 'model', 'description'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'string') return null;
    out[k] = o[k] as string;
  }
  return out;
}

async function snapshot(page: Page, arg: { mode: 'selling' } | { mode: 'profile' } | { mode: 'item'; id: string }): Promise<unknown> {
  try {
    return await page.evaluate(`(${SNAPSHOT_SRC})(${JSON.stringify({ ...arg, phrases: RESTRICTION_PHRASES })})`);
  } catch {
    return undefined;
  }
}

const blockOf = (b: SnapshotBase): PageBlockState | null => b.block ?? (b.restricted ? 'restricted' : null);

const onSellingPage = (path: string) => path === SELLING_PATH || path.startsWith(`${SELLING_PATH}/`);

const count = (raw: unknown, k: string): number => (isObj(raw) && typeof raw[k] === 'number' ? (raw[k] as number) : -1);

/**
 * The cards on the seller's list, once the list has rendered and holds still (two snapshots alike, at least one card).
 * A login, challenge or restriction page wins over everything. An empty list is "no listings" (D36) only after the whole
 * read window passed, the last snapshot readable with no item link and no price line at all, and no snapshot ever
 * showing a card, an item link or a price line (an item link or a price whose card cannot be read is never "no
 * listings"); otherwise it is list_not_rendered.
 */
export async function readSellingCards(page: Page, timing: PageReadTiming = DEFAULT_PAGE_READ_TIMING): Promise<SellingRead> {
  const deadline = Date.now() + timing.capMs;
  let lastKey: string | null = null;
  let failed = false;
  let sawCard = false;
  let lastEmpty = false;
  for (;;) {
    if (page.isClosed()) return { state: 'unavailable', reason: 'page_error' };
    const raw = await snapshot(page, { mode: 'selling' });
    const b = base(raw);
    const cards = b ? sellingCards(raw) : null;
    failed = b === null || cards === null;
    lastEmpty = false;
    if (b && cards) {
      const blocked = blockOf(b);
      if (blocked) return { state: blocked };
      if (!onSellingPage(b.path)) return { state: 'unavailable', reason: 'wrong_page' };
      if (cards.length === 0 && count(raw, 'links') === 0 && count(raw, 'priced') === 0) lastEmpty = true;
      else sawCard = true;
      const key = JSON.stringify(cards);
      if (cards.length > 0 && key === lastKey) return { state: 'ok', cards };
      lastKey = key;
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  if (lastEmpty && !sawCard) return { state: 'ok', cards: [] };
  return { state: 'unavailable', reason: failed ? 'page_error' : 'list_not_rendered' };
}

/**
 * Task str-10: the account's own Marketplace profile path (/marketplace/profile/<digits>/) when the selling page, read
 * once and unblocked, links exactly one (same origin, any query dropped); otherwise null. Never navigates. The path names
 * the account: callers navigate to it and never log or store it.
 */
export async function ownProfilePath(page: Page): Promise<string | null> {
  if (page.isClosed()) return null;
  const raw = await snapshot(page, { mode: 'selling' });
  const b = base(raw);
  if (!b || blockOf(b) || !onSellingPage(b.path) || !isObj(raw) || !Array.isArray(raw['profiles'])) return null;
  const ps = raw['profiles'] as unknown[];
  const [p] = ps;
  return ps.length === 1 && typeof p === 'string' && /^\/marketplace\/profile\/\d{1,30}\/$/.test(p) ? p : null;
}

/**
 * Task str-10: the item-link cards of the account's own profile page `expectedPath` (ownProfilePath), read like the
 * seller's list: stable (two snapshots alike, at least one card), or none only after the whole window with no item
 * link at all. Another page is wrong_page. The page must already be the profile; this never navigates.
 */
export async function readProfileCards(page: Page, expectedPath: string, timing: PageReadTiming = DEFAULT_PAGE_READ_TIMING): Promise<ProfileRead> {
  const want = expectedPath.replace(/\/+$/, '');
  const deadline = Date.now() + timing.capMs;
  let lastKey: string | null = null;
  let failed = false;
  let sawCard = false;
  let lastEmpty = false;
  for (;;) {
    if (page.isClosed()) return { state: 'unavailable', reason: 'page_error' };
    const raw = await snapshot(page, { mode: 'profile' });
    const b = base(raw);
    const cards = b ? sellingCards(raw) : null;
    const links = count(raw, 'links');
    failed = b === null || cards === null || links < 0;
    lastEmpty = false;
    if (!failed && b && cards) {
      const blocked = blockOf(b);
      if (blocked) return { state: blocked };
      if (want === '' || b.path.replace(/\/+$/, '') !== want) return { state: 'unavailable', reason: 'wrong_page' };
      if (cards.length === 0 && links === 0) lastEmpty = true;
      else sawCard = true;
      const key = JSON.stringify(cards);
      if (cards.length > 0 && key === lastKey) return { state: 'ok', cards, links };
      lastKey = key;
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  if (lastEmpty && !sawCard) return { state: 'ok', cards: [], links: 0 };
  return { state: 'unavailable', reason: failed ? 'page_error' : 'list_not_rendered' };
}

/** Whole-word, any-case match of `w` in `title`; a blank word never matches. */
function hasWord(title: string, w: string): boolean {
  const t = w.trim();
  if (t === '') return false;
  const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'iu').test(title);
}

/** The bridge's card rule: the exact price, and the year, make and model as whole words of the card's title. */
export function cardMatches(c: SellingCard, q: { year: number; make: string; model: string; price_usd: number }): boolean {
  return c.price === q.price_usd && hasWord(c.title, String(q.year)) && hasWord(c.title, q.make) && hasWord(c.title, q.model);
}

/**
 * The fields item `id`'s page shows, each only when the page shows it once and unambiguously (a "See more", on its
 * own line or at the end of the text, drops the description). The page must already be that item's; this never navigates.
 */
export async function observeItem(page: Page, id: string, timing: PageReadTiming = DEFAULT_PAGE_READ_TIMING): Promise<ItemRead> {
  if (!LISTING_ID_RE.test(id)) return { state: 'unavailable', reason: 'wrong_page' };
  const deadline = Date.now() + timing.capMs;
  let failed = false;
  for (;;) {
    if (page.isClosed()) return { state: 'unavailable', reason: 'page_error' };
    const raw = await snapshot(page, { mode: 'item', id });
    const b = base(raw);
    const observed = b ? itemObserved(raw) : null;
    failed = b === null || observed === null || !isObj(raw) || typeof raw['gone'] !== 'boolean' || typeof raw['rendered'] !== 'boolean';
    if (!failed && b && observed && isObj(raw)) {
      const blocked = blockOf(b);
      if (blocked) return { state: blocked };
      if (raw['pathId'] !== id) return { state: 'unavailable', reason: 'wrong_page' };
      if (raw['gone'] === true) return { state: 'not_found' };
      if (raw['rendered'] === true) return { state: 'ok', observed };
    }
    if (Date.now() + timing.pollMs > deadline) break;
    await sleep(timing.pollMs);
  }
  return { state: 'unavailable', reason: failed ? 'page_error' : 'item_not_rendered' };
}

/**
 * Task wkr-phase1-saves-groups-operator: the block state of whatever page is open (a login, checkpoint or restriction
 * page, by the same paths and phrases as every read here), null when none, undefined when the page cannot be read.
 * Never navigates.
 */
export async function pageBlockState(page: Page): Promise<PageBlockState | null | undefined> {
  if (page.isClosed()) return undefined;
  const b = base(await snapshot(page, { mode: 'profile' }));
  return b ? blockOf(b) : undefined;
}
