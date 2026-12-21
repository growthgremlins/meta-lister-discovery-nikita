import type { IncomingMessage, ServerResponse } from 'node:http';
import { deflateSync } from 'node:zlib';
import { randomToken } from '../../shared/crypto.js';
import { HttpError, readForm, readJson, redirect, sendBytes, sendHtml, sendJson } from '../../shared/http.js';
import type { Logger } from '../../shared/log.js';
import { TokenBucket } from '../../shared/rate-limit.js';
import type { Cloud } from '../context.js';
import {
  claimRepSoldLink,
  dealershipStock,
  forgetThisSoldDevice,
  recentSales,
  repListings,
  SOLD_COOKIE,
  soldActorForStaff,
  soldActorFromDevice,
  soldMarkSold,
  soldPhoto,
  soldSale,
  soldUndo,
  soldVehicle,
  type RecentSale,
  type SoldActor,
  type SoldCar,
  type SoldCarPage,
  type SoldPageSettings,
  type SoldSaleView,
} from '../services/rep-access.js';
import { usd } from '../services/util.js';
import { formText, type DashboardKit } from './kit.js';
import { csrfField, esc, renderSoldShell, sendPage, showPage } from './layout.js';
import { assertSoldCsrf, readCookie, soldCookie, soldCsrfToken } from './session.js';

/*
 * The salesperson's Sold page (task sold-2-rep-sold-page, owner decisions D56/D57, docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md).
 * Everything for the salesperson lives under /sold/, so the public listener (and Funnel) can expose this path alone:
 *   GET  /sold/                 the rep's cars (a remembered device), or one same page for any other device
 *   GET  /sold/all              any in-stock car of the dealership ("a car that is not on my list")
 *   GET  /sold/car/:id          one car: who asked about it, the buyer's name and one big Mark sold button
 *   POST /sold/car/:id/mark     Mark sold (Origin, then the device, then the page's CSRF value)
 *   GET  /sold/sale/:id         the confirmation, with Undo for the rest of the day
 *   POST /sold/sale/:id/undo    Undo
 *   POST /sold/forget           "Not you? Forget this device"
 *   GET  /sold/photo/:id        a photo of a car of the rep's dealership
 *   POST /sold/claim            {link} -> the Sold cookie for this device; one same answer for every bad link
 *   GET  /sold/manifest.webmanifest, /sold/icon.svg, /sold/icon-192.png, /sold/icon-512.png   Add to Home Screen
 * The personal link's secret sits in the URL fragment, which browsers never send: the page's script reads it, clears it
 * from the address bar and posts it once. The cookie it gets back is HttpOnly, scoped to /sold and grants only this
 * salesperson's Sold page; nothing under /admin reads it. Nothing here logs a secret or a buyer's name.
 * Staff open the same pages for any salesperson from the dashboard, under /admin/accounts/:id/sold (registerSoldStaffPages).
 */

const UNKNOWN_TEXT = 'Open your personal link once on this device, or ask your manager.';
const NOT_HERE_TEXT = 'This page is not here. Go back to your Sold page and try again.';
const STALE_TEXT = 'This page was open too long. Go back, reload it and try again.';
/** Personal-link tries: generous for a showroom behind one address, still a ceiling for anyone guessing. */
const CLAIMS_PER_SECOND = 20 / 60;
const CLAIMS_BURST = 40;
const CLAIMS_ALL_PER_SECOND = 120 / 60;
const CLAIMS_ALL_BURST = 120;
const MAX_TRACKED_ADDRESSES = 10_000;
const REFUSAL_LOG_EVERY_MS = 10_000;
const FORM_BYTES = 10_000;

/** Where the pages of one Sold page live: /sold for the salesperson, /admin/accounts/:id/sold for staff. */
interface SoldPaths {
  home: string;
  all: string;
  car(vehicleId: string): string;
  sale(saleId: string): string;
  photo(photoId: string): string;
  /** The rep's own page only: forget this device. */
  forget?: string;
}

const enc = encodeURIComponent;

const REP_PATHS: SoldPaths = {
  home: '/sold/',
  all: '/sold/all',
  car: (id) => `/sold/car/${enc(id)}`,
  sale: (id) => `/sold/sale/${enc(id)}`,
  photo: (id) => `/sold/photo/${enc(id)}`,
  forget: '/sold/forget',
};

function staffPaths(accountId: string): SoldPaths {
  const base = `/admin/accounts/${enc(accountId)}/sold`;
  return {
    home: base,
    all: `${base}/all`,
    car: (id) => `${base}/car/${enc(id)}`,
    sale: (id) => `${base}/sale/${enc(id)}`,
    photo: (id) => `/admin/photos/${enc(id)}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering, shared by the salesperson's page and the staff view.

/** A date as "Dec 2, 2026" in the dealership's time zone. */
function shortDate(at: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: timezone }).format(at);
  } catch {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(at);
  }
}

function dayKey(at: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

function carLine(car: { stock_number: string | null; price_cents?: number }): string {
  const parts = [];
  if (car.stock_number) parts.push(`Stock ${esc(car.stock_number)}`);
  if (car.price_cents !== undefined && car.price_cents > 0) parts.push(esc(usd(car.price_cents)));
  return parts.join(' · ');
}

function carRow(paths: SoldPaths, car: SoldCar): string {
  const pic = car.photo_id ? `<img class="ph" src="${esc(paths.photo(car.photo_id))}" alt="" loading="lazy">` : '<span class="logo" aria-hidden="true">🚗</span>';
  return `<a class="row" href="${esc(paths.car(car.vehicle_id))}">${pic}<span class="t"><b>${esc(car.title)}</b><small>${carLine(car)}</small></span><span class="chev">›</span></a>`;
}

function searchForm(action: string, q: string): string {
  return `<form class="find" method="get" action="${esc(action)}" role="search"><input type="search" name="q" value="${esc(q)}" placeholder="Year, make, model or stock number" aria-label="Search cars" autocomplete="off"><button type="submit">Search</button></form>`;
}

function hintHtml(userAgent: string): string {
  const phone = /Mobi|iPhone|iPad|Android/i.test(userAgent);
  const text = phone
    ? '<p><b>Keep this page one tap away.</b> On an iPhone tap Share, then Add to Home Screen. On Android open the ⋮ menu, then Add to Home Screen or Install app. It appears as an app named Sold.</p>'
    : '<p><b>Keep this page handy.</b> Press Ctrl+D (⌘+D on a Mac) to bookmark it. Next time the plain address /sold opens it on this computer.</p>';
  return `<div class="callout" data-testid="sold-hint">${text}</div>`;
}

function recentHtml(paths: SoldPaths, recent: RecentSale[], timezone: string | null): string {
  if (recent.length === 0) return '';
  const rows = recent
    .map(
      (r) =>
        `<a class="row" href="${esc(paths.sale(r.sale_id))}"><span class="t"><b>${esc(r.title)}</b><small>${carLine(r)}${r.stock_number ? ' · ' : ''}Sold ${esc(shortDate(r.sold_at, timezone ?? 'UTC'))}</small></span><span class="chev">›</span></a>`,
    )
    .join('');
  return `<section class="card" data-testid="sold-recent"><h2>My recent sales</h2>${rows}</section>`;
}

function homeBody(opts: { actor: SoldActor; paths: SoldPaths; cars: SoldCar[]; recent: RecentSale[]; q: string; csrf: string; hint: string; timezone: string | null }): string {
  const { actor, paths, cars, q } = opts;
  const list = cars.length
    ? cars.map((c) => carRow(paths, c)).join('')
    : `<p>${q ? 'None of your cars matches that search.' : 'No cars are listed on your account right now.'}</p>`;
  const forget = paths.forget
    ? `<form method="post" action="${esc(paths.forget)}" class="note">${csrfField(opts.csrf)}Not ${esc(actor.displayName)}? <button type="submit">Forget this device</button></form>`
    : '';
  return `<p class="sold-who" data-testid="sold-rep-name">${esc(actor.displayName)}</p>${opts.hint}
${searchForm(paths.home, q)}
<section class="card"><h2>My cars</h2>${list}</section>
<p><a class="btn" href="${esc(paths.all)}">A car that is not on my list</a></p>
${recentHtml(paths, opts.recent, opts.timezone)}${forget}`;
}

function allBody(opts: { actor: SoldActor; paths: SoldPaths; cars: SoldCar[]; q: string }): string {
  const list = opts.cars.length ? opts.cars.map((c) => carRow(opts.paths, c)).join('') : `<p>${opts.q ? 'No car in stock matches that search.' : 'No car is in stock right now.'}</p>`;
  return `<p class="sold-who" data-testid="sold-rep-name">${esc(opts.actor.displayName)}</p>
<p><a href="${esc(opts.paths.home)}">‹ My cars</a></p>
${searchForm(opts.paths.all, opts.q)}
<section class="card"><h2>Every car in stock</h2>${list}</section>`;
}

function alreadyText(sale: { sold_at: Date; seller: string }, timezone: string): string {
  return `Already marked sold on ${esc(shortDate(sale.sold_at, timezone))} by ${esc(sale.seller)}.`;
}

function carBody(opts: { actor: SoldActor; paths: SoldPaths; view: SoldCarPage; csrf: string; markAction: string }): string {
  const { view, paths } = opts;
  const car = view.car;
  const hero = car.photo_id ? `<img class="hero" src="${esc(paths.photo(car.photo_id))}" alt="">` : '';
  const head = `<p><a href="${esc(paths.home)}">‹ My cars</a></p>${hero}<h2>${esc(car.title)}</h2><p>${carLine(car)}</p>`;
  if (view.sale) {
    const own = view.sale.account_id === opts.actor.accountId ? ` <a href="${esc(paths.sale(view.sale.sale_id))}">See the sale</a>` : '';
    return `${head}<div class="callout"><p>${alreadyText(view.sale, view.timezone)}${own}</p></div>`;
  }
  const picks = view.inquirers.length
    ? `<p><b>Sold to</b> (tap a name)</p><div class="picks">${view.inquirers
        .map((i) => `<label><input type="radio" name="buyer_lead_id" value="${esc(i.lead_id)}"><span>${esc(i.name)}</span></label>`)
        .join('')}</div><label>Or type the buyer's name <input type="text" name="buyer_name" maxlength="120" autocomplete="off"></label>`
    : `<label><b>Sold to</b> <input type="text" name="buyer_name" maxlength="120" autocomplete="off" placeholder="The buyer's name"></label>`;
  return `${head}<form method="post" action="${esc(opts.markAction)}">${csrfField(opts.csrf)}${picks}
<button type="submit" class="primary big mark" data-testid="sold-mark">Mark sold</button></form>
<p class="note">The listing comes down and the other people who asked get a follow-up after a manager checks it.</p>`;
}

function followUpText(n: number): string {
  if (n <= 0) return 'Nobody else asked about it, so no follow-up is needed.';
  const who = n === 1 ? '1 other person' : `${n} other people`;
  return `${who} who asked about it will get a follow-up after a manager checks it on the Replies page.`;
}

function saleBody(opts: { paths: SoldPaths; view: SoldSaleView; csrf: string; already: boolean; undoAction: string; now: Date }): string {
  const { view, paths } = opts;
  const back = `<p><a class="btn" href="${esc(paths.home)}">Back to my cars</a></p>`;
  if (view.undone_at) {
    return `<div class="callout" data-testid="sold-undone"><p><b>${esc(view.car.title)}</b>: the sale was undone. The car counts as in stock again.</p></div>${back}`;
  }
  const already = opts.already ? `<div class="callout"><p>${alreadyText(view, view.timezone)}</p></div>` : '';
  const sameDay = dayKey(view.sold_at, view.timezone) === dayKey(opts.now, view.timezone);
  const undo =
    view.can_undo && sameDay
      ? `<form method="post" action="${esc(opts.undoAction)}">${csrfField(opts.csrf)}<p class="note">Wrong car? You can undo this for the rest of the day. <button type="submit" data-testid="sold-undo">Undo</button></p></form>`
      : '';
  const listing = view.listings > 0 ? 'The listing is being taken down.' : 'It was not listed, so nothing needs to come down.';
  return `${already}<section class="card" data-testid="sold-done"><h2>Sold</h2><p><b>${esc(view.car.title)}</b>${view.car.stock_number ? ` · Stock ${esc(view.car.stock_number)}` : ''}<br>Marked sold on ${esc(shortDate(view.sold_at, view.timezone))} by ${esc(view.seller)}.</p><p>${listing}</p><p>${esc(followUpText(view.follow_ups))}</p></section>${undo}${back}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Add to Home Screen: the manifest and the icons (drawn here, no image files in the repo).

const ICON_PURPLE: [number, number, number] = [0x78, 0x51, 0xa9];

export const SOLD_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#7851A9"/>' +
  '<path d="M18 34l9 9 19-21" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const MANIFEST = JSON.stringify({
  name: 'Sold',
  short_name: 'Sold',
  description: 'Mark a car sold in three taps.',
  start_url: '/sold/',
  scope: '/sold/',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#7851A9',
  icons: [
    { src: '/sold/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/sold/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/sold/icon.svg', sizes: 'any', type: 'image/svg+xml' },
  ],
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Distance from point p to the segment a-b. */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** The app icon: a white check mark on the dashboard's purple, full bleed (the phone rounds the corners). */
export function soldIconPng(size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // colour type: RGB
  const raw = Buffer.alloc(size * (1 + size * 3));
  const half = (7 / 64) * size * 0.5;
  const [ax, ay, bx, by, cx, cy] = [18, 34, 27, 43, 46, 22].map((v) => (v / 64) * size) as [number, number, number, number, number, number];
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 3);
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d = Math.min(segmentDistance(px, py, ax, ay, bx, by), segmentDistance(px, py, bx, by, cx, cy));
      // A one-pixel soft edge, so the mark is not jagged.
      const white = Math.max(0, Math.min(1, half - d + 0.5));
      for (let k = 0; k < 3; k++) raw[row + 1 + x * 3 + k] = Math.round(ICON_PURPLE[k]! * (1 - white) + 255 * white);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const icons = new Map<number, Buffer>();
function icon(size: number): Buffer {
  let png = icons.get(size);
  if (!png) {
    png = soldIconPng(size);
    icons.set(size, png);
  }
  return png;
}

/** The script of the page an unknown device sees: when the address carries a personal link, it claims it once. */
const CLAIM_SCRIPT = `(function(){var m=/^#([A-Za-z0-9_-]{43})$/.exec(location.hash);if(!m)return;
history.replaceState(null,'',location.pathname+location.search);var out=document.getElementById('sold-msg');out.hidden=false;out.textContent='Opening your Sold page…';
fetch('/sold/claim',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({link:m[1]})})
.then(function(r){if(r.ok){location.replace('/sold/?welcome=1');return;}out.textContent=r.status===429?'Too many tries from here. Wait a minute, then open your link again.':'This link does not work any more. Ask your manager for a new one.';})
.catch(function(){out.textContent='No connection. Check the network, then open your link again.';});})();`;

function unknownHtml(nonce: string): string {
  return renderSoldShell({
    title: 'Sold',
    body: `<p class="callout" id="sold-msg" role="status" hidden></p><p>${esc(UNKNOWN_TEXT)}</p>`,
    nonce,
    script: CLAIM_SCRIPT,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The salesperson's side: one handler for everything under /sold, run before the router.

export interface SoldPage {
  /** True when the path belongs to the Sold page (and the request was answered). */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

/** The path belongs to the Sold page: /sold or anything under /sold/. */
export function isSoldPath(pathname: string): boolean {
  return pathname === '/sold' || pathname.startsWith('/sold/');
}

/** Counts refusals and writes one log line at most every ten seconds: a count only, never what was sent. */
class RefusalCounter {
  private counts: Record<string, number> = {};
  private lastLog = 0;
  constructor(private readonly logger: Logger) {}
  note(kind: 'link_not_valid' | 'too_many_tries' | 'bad_origin' | 'bad_request' | 'bad_csrf'): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    const now = Date.now();
    if (now - this.lastLog < REFUSAL_LOG_EVERY_MS) return;
    this.lastLog = now;
    this.logger.log('warn', 'sold page refusals', { ...this.counts });
    this.counts = {};
  }
}

function clientAddress(req: IncomingMessage): string {
  const host = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const forwarded = req.headers['x-forwarded-for'];
  if ((host === '127.0.0.1' || host === '::1') && typeof forwarded === 'string' && forwarded.trim()) {
    const parts = forwarded.split(',');
    return parts[parts.length - 1]!.trim().slice(0, 64);
  }
  return host;
}

const ROUTES: { method: string; pattern: RegExp; name: string }[] = [
  { method: 'GET', pattern: /^\/sold\/all$/, name: 'all' },
  { method: 'GET', pattern: /^\/sold\/car\/([^/]+)$/, name: 'car' },
  { method: 'POST', pattern: /^\/sold\/car\/([^/]+)\/mark$/, name: 'mark' },
  { method: 'GET', pattern: /^\/sold\/sale\/([^/]+)$/, name: 'sale' },
  { method: 'POST', pattern: /^\/sold\/sale\/([^/]+)\/undo$/, name: 'undo' },
  { method: 'GET', pattern: /^\/sold\/photo\/([^/]+)$/, name: 'photo' },
  { method: 'POST', pattern: /^\/sold\/forget$/, name: 'forget' },
];

export function soldPageHandler(cloud: Cloud, settings: SoldPageSettings, logger: Logger): SoldPage {
  const everyone = new TokenBucket(CLAIMS_ALL_PER_SECOND, CLAIMS_ALL_BURST);
  const perAddress = new Map<string, TokenBucket>();
  const refusals = new RefusalCounter(logger);

  const policy = (nonce: string) =>
    `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; ` +
    `manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

  /*
   * Referrer-Policy same-origin, not no-referrer: with no-referrer a browser sends "Origin: null" on a form POST, and the
   * Origin check below would refuse the rep's own Mark sold. The fragment (the link's secret) is never in a referrer.
   */
  const secure = (res: ServerResponse, nonce: string) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', policy(nonce));
  };

  const allowClaim = (req: IncomingMessage): boolean => {
    const address = clientAddress(req);
    let bucket = perAddress.get(address);
    if (!bucket) {
      if (perAddress.size >= MAX_TRACKED_ADDRESSES) perAddress.clear();
      bucket = new TokenBucket(CLAIMS_PER_SECOND, CLAIMS_BURST);
      perAddress.set(address, bucket);
    }
    return bucket.take() && everyone.take();
  };

  const page = (res: ServerResponse, status: number, title: string, body: string) => sendHtml(res, status, renderSoldShell({ title, body }));
  const problem = (res: ServerResponse, status: number, text: string) =>
    page(res, status, status === 404 ? 'Not here' : 'That did not work', `<p class="problem">${esc(text)}</p><p><a href="/sold/">Back to my cars</a></p>`);

  const claim = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers.origin !== settings.origin) {
      refusals.note('bad_origin');
      return sendJson(res, 403, { error: 'BAD_ORIGIN' });
    }
    if (!allowClaim(req)) {
      refusals.note('too_many_tries');
      return sendJson(res, 429, { error: 'TOO_MANY_TRIES' });
    }
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      refusals.note('bad_request');
      return sendJson(res, 415, { error: 'JSON_REQUIRED' });
    }
    let body: unknown;
    try {
      body = await readJson(req, 2048);
    } catch (err) {
      refusals.note('bad_request');
      return sendJson(res, err instanceof HttpError ? err.status : 400, { error: 'BAD_REQUEST' });
    }
    const link = body && typeof body === 'object' ? (body as Record<string, unknown>)['link'] : undefined;
    const claimed = await claimRepSoldLink(cloud, link);
    if (!claimed) {
      refusals.note('link_not_valid');
      return sendJson(res, 404, { error: 'LINK_NOT_VALID' });
    }
    res.setHeader('set-cookie', soldCookie(req, SOLD_COOKIE, claimed.deviceSecret));
    sendJson(res, 200, { ok: true });
  };

  /** A POST from the rep's page: the configured origin, then a remembered device, then the page's CSRF value. */
  const postForm = async (req: IncomingMessage, deviceSecret: string): Promise<FormData> => {
    if (Number(req.headers['content-length'] ?? 0) > FORM_BYTES) {
      req.resume();
      throw new HttpError(413, 'BODY_TOO_LARGE');
    }
    const form = await readForm(req, FORM_BYTES);
    try {
      assertSoldCsrf(cloud, deviceSecret, form.get('csrf'));
    } catch (err) {
      refusals.note('bad_csrf');
      throw err;
    }
    return form;
  };

  const serve = async (req: IncomingMessage, res: ServerResponse, url: URL, nonce: string): Promise<void> => {
    const { pathname } = url;
    const method = req.method ?? 'GET';
    if (pathname === '/sold' && method === 'GET') return redirect(res, '/sold/', 302);
    if (method === 'GET' && pathname === '/sold/manifest.webmanifest') {
      res.setHeader('cache-control', 'public, max-age=3600');
      return sendBytes(res, 'application/manifest+json', Buffer.from(MANIFEST));
    }
    if (method === 'GET' && pathname === '/sold/icon.svg') {
      res.setHeader('cache-control', 'public, max-age=86400');
      return sendBytes(res, 'image/svg+xml', Buffer.from(SOLD_ICON_SVG));
    }
    const iconMatch = /^\/sold\/icon-(192|512)\.png$/.exec(pathname);
    if (method === 'GET' && iconMatch) {
      res.setHeader('cache-control', 'public, max-age=86400');
      return sendBytes(res, 'image/png', icon(Number(iconMatch[1])));
    }
    if (method === 'POST' && pathname === '/sold/claim') return claim(req, res);

    if (method === 'POST' && req.headers.origin !== settings.origin) {
      refusals.note('bad_origin');
      req.resume();
      return problem(res, 403, STALE_TEXT);
    }
    const deviceSecret = readCookie(req, SOLD_COOKIE);
    const actor = await soldActorFromDevice(cloud, deviceSecret);
    if (pathname === '/sold/' && method === 'GET') {
      if (!actor) return sendHtml(res, 200, unknownHtml(nonce));
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
      const [cars, recent] = await Promise.all([repListings(cloud, actor, q), recentSales(cloud, actor)]);
      const tz = await dealershipTimezone(cloud, actor);
      const hint = url.searchParams.get('welcome') === '1' ? hintHtml(String(req.headers['user-agent'] ?? '')) : '';
      return page(res, 200, 'Sold', homeBody({ actor, paths: REP_PATHS, cars, recent, q, csrf: soldCsrfToken(cloud, deviceSecret!), hint, timezone: tz }));
    }
    const route = ROUTES.map((r) => ({ r, m: r.method === method ? r.pattern.exec(pathname) : null })).find((x) => x.m);
    if (!actor || !route) {
      req.resume();
      return problem(res, 404, NOT_HERE_TEXT);
    }
    const id = route.m![1] ? decodeURIComponent(route.m![1]) : '';
    const csrf = soldCsrfToken(cloud, deviceSecret!);
    switch (route.r.name) {
      case 'all': {
        const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
        return page(res, 200, 'Every car', allBody({ actor, paths: REP_PATHS, cars: await dealershipStock(cloud, actor, q), q }));
      }
      case 'car': {
        const view = await soldVehicle(cloud, actor, id);
        return page(res, 200, 'Mark sold', carBody({ actor, paths: REP_PATHS, view, csrf, markAction: `${REP_PATHS.car(id)}/mark` }));
      }
      case 'mark': {
        const form = await postForm(req, deviceSecret!);
        const result = await soldMarkSold(cloud, actor, id, { buyerLeadId: formText(form, 'buyer_lead_id'), buyerName: rawText(form, 'buyer_name') });
        return redirect(res, `${REP_PATHS.sale(String(result.sale['sale_id']))}${result.created ? '' : '?already=1'}`);
      }
      case 'sale': {
        const view = await soldSale(cloud, actor, id);
        const already = url.searchParams.get('already') === '1';
        return page(res, 200, view.undone_at ? 'Sale undone' : 'Sold', saleBody({ paths: REP_PATHS, view, csrf, already, undoAction: `${REP_PATHS.sale(id)}/undo`, now: new Date() }));
      }
      case 'undo': {
        await postForm(req, deviceSecret!);
        await soldUndo(cloud, actor, id);
        return redirect(res, REP_PATHS.sale(id));
      }
      case 'photo': {
        const photo = await soldPhoto(cloud, actor, id);
        res.setHeader('content-security-policy', "default-src 'none'; sandbox");
        res.setHeader('cache-control', 'private, max-age=3600');
        return sendBytes(res, photo.contentType, photo.bytes);
      }
      case 'forget': {
        await postForm(req, deviceSecret!);
        await forgetThisSoldDevice(cloud, actor);
        res.setHeader('set-cookie', soldCookie(req, SOLD_COOKIE, ''));
        return redirect(res, '/sold/');
      }
    }
  };

  return {
    async handle(req, res) {
      const url = new URL(req.url ?? '/', 'http://local');
      if (!isSoldPath(url.pathname)) return false;
      const nonce = randomToken(18);
      secure(res, nonce);
      try {
        await serve(req, res, url, nonce);
      } catch (err) {
        if (res.headersSent) {
          res.destroy();
          return true;
        }
        if (err instanceof HttpError && err.status < 500) {
          // Plain words; a refusal never repeats what was typed (the buyer-name messages do not contain the name).
          const text =
            err.status === 404
              ? NOT_HERE_TEXT
              : err.code === 'CSRF'
                ? STALE_TEXT
                : err.status === 413
                  ? 'That was too much to send.'
                  : err.code === 'UNDO_TOO_LATE'
                    ? 'A sale can be undone only on the day it was marked. Ask your manager.'
                    : err.code === 'SALE_ALREADY_UNDONE'
                      ? 'This sale was already undone.'
                      : err.status === 400 || err.status === 429
                        ? sentence(err.message)
                        : 'That did not work. Go back, reload the page and try again.';
          problem(res, err.status, text);
        } else {
          logger.log('error', 'sold page failed', { method: req.method, path: url.pathname.replace(/\/sold\/(car|sale|photo)\/[^/]+/, '/sold/$1/:id'), error: String(err) });
          problem(res, 500, 'Something went wrong on our side. Reload the page before you try again.');
        }
      }
      return true;
    },
  };
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return 'Please check what you entered.';
  const first = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** A form value as typed (the service trims it and checks its length). */
function rawText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

async function dealershipTimezone(cloud: Cloud, actor: SoldActor): Promise<string | null> {
  const row = await cloud.db.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [actor.dealershipId]);
  return row?.['timezone'] ? String(row['timezone']) : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The staff side: the same pages for any salesperson, inside the dashboard (signed-in staff, the dashboard's CSRF).

export function registerSoldStaffPages(kit: DashboardKit, cloud: Cloud): void {
  const base = '/admin/accounts/:accountId/sold';
  const title = (actor: SoldActor, what: string) => `${what}: ${actor.displayName}`;

  kit.page(base, async (ctx, s) => {
    const actor = await soldActorForStaff(cloud, s.staff, ctx.params['accountId']!);
    const q = (ctx.url.searchParams.get('q') ?? '').trim().slice(0, 100);
    const [cars, recent] = await Promise.all([repListings(cloud, actor, q), recentSales(cloud, actor)]);
    const intro = `<p class="note">You are looking at ${esc(actor.displayName)}'s Sold page. A sale you mark here is recorded as yours, for their account.</p>`;
    const body = homeBody({ actor, paths: staffPaths(actor.accountId), cars, recent, q, csrf: s.csrf, hint: '', timezone: await dealershipTimezone(cloud, actor) });
    showPage(ctx.res, s, title(actor, 'Sold page'), `<div class="sold">${body}${intro}</div>`);
  });

  kit.page(`${base}/all`, async (ctx, s) => {
    const actor = await soldActorForStaff(cloud, s.staff, ctx.params['accountId']!);
    const q = (ctx.url.searchParams.get('q') ?? '').trim().slice(0, 100);
    showPage(ctx.res, s, title(actor, 'Every car'), `<div class="sold">${allBody({ actor, paths: staffPaths(actor.accountId), cars: await dealershipStock(cloud, actor, q), q })}</div>`);
  });

  kit.page(`${base}/car/:vehicleId`, async (ctx, s) => {
    const actor = await soldActorForStaff(cloud, s.staff, ctx.params['accountId']!);
    const paths = staffPaths(actor.accountId);
    const view = await soldVehicle(cloud, actor, ctx.params['vehicleId']!);
    showPage(ctx.res, s, title(actor, 'Mark sold'), `<div class="sold">${carBody({ actor, paths, view, csrf: s.csrf, markAction: `${paths.car(view.car.vehicle_id)}/mark` })}</div>`);
  });

  kit.action(`${base}/car/:vehicleId/mark`, async (ctx, s, form) => {
    const actor = await soldActorForStaff(cloud, s.staff, ctx.params['accountId']!);
    const result = await soldMarkSold(cloud, actor, ctx.params['vehicleId']!, { buyerLeadId: formText(form, 'buyer_lead_id'), buyerName: rawText(form, 'buyer_name') });
    redirect(ctx.res, `${staffPaths(actor.accountId).sale(String(result.sale['sale_id']))}${result.created ? '' : '?already=1'}`);
  });

  kit.page(`${base}/sale/:saleId`, async (ctx, s) => {
    const actor = await soldActorForStaff(cloud, s.staff, ctx.params['accountId']!);
    const paths = staffPaths(actor.accountId);
    const view = await soldSale(cloud, actor, ctx.params['saleId']!);
    const already = ctx.url.searchParams.get('already') === '1';
    const body = saleBody({ paths, view, csrf: s.csrf, already, undoAction: `${paths.sale(view.sale_id)}/undo`, now: new Date() });
    showPage(ctx.res, s, title(actor, view.undone_at ? 'Sale undone' : 'Sold'), `<div class="sold">${body}</div>`);
  });

  kit.action(`${base}/sale/:saleId/undo`, async (ctx, s) => {
    const actor = await soldActorForStaff(cloud, s.staff, ctx.params['accountId']!);
    await soldUndo(cloud, actor, ctx.params['saleId']!);
    redirect(ctx.res, staffPaths(actor.accountId).sale(ctx.params['saleId']!));
  });
}

/** Sends a page built with renderSoldShell (used by the staff link page as well). */
export function sendSoldPage(res: ServerResponse, status: number, html: string): void {
  sendPage(res, status, html);
}
