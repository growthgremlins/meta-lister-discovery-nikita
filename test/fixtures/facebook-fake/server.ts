import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import type { BrowserContext, BrowserContextOptions, Request } from 'playwright';
import { bashPath, findBash } from '../../helpers/pilot-tls.js';
import { handleAccountMarket, type FakeAccountMarket } from './account-market.js';
import { handlePhase1, type FakePhase1 } from './phase1.js';

const execFileAsync = promisify(execFile);

/*
 * SIMULATED Facebook for tests (task sgn-1). A plain local HTTPS server on 127.0.0.1 that answers the handful of
 * addresses the sign-in and the session check touch. It is NOT Facebook and proves nothing about Facebook: what the
 * real /me does is an inference until the owner-approved live run. No test may reach the real facebook.com or any Meta
 * host.
 *
 * How the test browser reaches it: the test launch (and only the test launch) maps the name www.facebook.com to this
 * server with Chromium's --host-resolver-rules and maps every other name to nothing (fakeLaunchArgs). The server uses
 * a throwaway self-signed certificate made for each run with openssl (as the pilot TLS tests do), and the test context
 * accepts it (FAKE_CONTEXT_OPTIONS). A real server is needed because Chromium never sends the target of a redirect
 * through Playwright's routes, so a routed fake cannot answer the redirects /me makes (measured, 2026-11-15).
 *
 * The same server also stands in for "some other website" under OUTSIDE_HOST, so a test can see whether a redirect to
 * another site really got out of the browser: anything it is asked for is kept in outsideHits.
 */

/** TEST FIXTURE identity. Only tests type the password, through the sign-in input path, like a person. */
export const FAKE_FB_USER = {
  email: 'jane.seller@example.test',
  password: 'fb-fixture-pw-7Kq2',
  vanity: 'jane.seller.42',
  id: '100012345678901',
} as const;

/**
 * What GET /me answers. "session": the profile when the request carries a session cookie the fake login form set (so
 * the answer depends on what the browser profile kept), the login page otherwise. The other modes answer the same
 * whatever the cookies.
 */
export type MeMode =
  | 'session'
  | 'logged_out'
  | 'checkpoint'
  | 'two_step'
  | 'vanity'
  | 'profile_id'
  | 'other_vanity'
  | 'stay'
  | 'home'
  | 'foreign'
  | 'outside';

/**
 * A stand-in for any other website, answered by this same local server (fakeLaunchArgs maps the name to it in the test
 * launch only). Nothing the worker allows may ever reach it: every test that asks for it expects it to be stopped.
 */
export const OUTSIDE_HOST = 'outside.example';
export const OUTSIDE_LANDING = `https://${OUTSIDE_HOST}/landing`;

/**
 * A TEST FIXTURE person the fake knows (task e2e-3). Opt-in through startFakeFacebook({ users }); without it the fake
 * knows only FAKE_FB_USER and behaves exactly as before.
 *  twoFactorCode  the right password leads to a code page first; only the right code hands out the session.
 *  checkpoint     the right password leads to a security check, and so does /me afterwards (the fake never lets go).
 */
export interface FakeUser {
  readonly email: string;
  readonly password: string;
  readonly vanity: string;
  readonly id: string;
  readonly twoFactorCode?: string;
  readonly checkpoint?: boolean;
}

/** Where the fake's code page lives and where its form posts. Under /two_step_verification, as a challenge path. */
export const FAKE_TWO_FACTOR_PATH = '/two_step_verification/authentication/';
const TWO_FACTOR_SUBMIT = '/two_step_verification/submit/';
/** The fake's own cookie naming the signed-in person's numeric id, set with the session (made up: not a Facebook cookie). */
export const USER_ID_COOKIE = 'fake_uid';
const PENDING_COOKIE = 'fake_pending';

export interface FakeFacebook {
  /** https://127.0.0.1:<port> */
  readonly url: string;
  readonly port: number;
  meMode: MeMode;
  /** A login with the right password happened (the session cookie was handed out). */
  signedIn: boolean;
  /** Paths (with query) the fake was asked for, in order. Never bodies. */
  readonly hits: string[];
  /** How many login forms were posted. The password itself is never kept. */
  logins: number;
  /** Paths the OUTSIDE_HOST stand-in was asked for. Any entry means a request got out to "another site". */
  readonly outsideHits: string[];
  /** While true, GET /login... waits, so a tab on its way back to the sign-in page stays where it is. */
  holdLogin: boolean;
  /** Ends holdLogin and answers every held request. */
  releaseHeld(): void;
  /** Every session the fake handed out stops counting, as if the site signed everyone out. */
  logOutEveryone(): void;
  /** What each GET /me answered in 'session' mode: the vanity it sent the browser to, 'logged_out', 'checkpoint' or 'two_step'. */
  readonly meAnswers: string[];
  /** Two-factor codes posted, right or wrong. The code itself is never kept. */
  codeTries: number;
  /** The throwaway certificate (PEM, public part), so a test can pin its key for Chromium if it must. */
  readonly certPem: string;
  /** The stand-in for the extension's license host (LICENSE_HOST). Request headers are never read or kept. */
  readonly license: FakeLicense;
  /** The fake Marketplace pages (signed-in sessions only). */
  readonly market: FakeMarket;
  /** The license host's colleague-registry calls (the Store build's record_fill, mark_posted, clear_post, sold_listings). */
  readonly registry: FakeRegistry;
  /**
   * The Store's description call (POST /functions/v1/describe). text null (the default): answered 404 as before. A
   * text: the fixture key gets it back. Only p_key is read from the body; calls counts every POST, answered or not.
   */
  readonly describe: { text: string | null; calls: number };
  /** Paths the DEALER_HOST stand-in was asked for, in order. */
  readonly dealerHits: string[];
  /**
   * The Store's background edits (POST /functions/v1/edit-photo). mode 'off' (the default): answered 404, as before.
   * 'ok': a probe says generate and cache-only are on; a spending edit (no cacheOnly) makes the photo's background and
   * answers it; a cache-only edit answers it only once made, and 'missing' before. 'provider': spending edits fail.
   * Only p_key, probe, job, cancel, image, scene, cacheOnly and try are read; the key and the image are never kept
   * (made holds a hash of image, scene and try). No real Supabase or fal is ever asked.
   */
  readonly editPhoto: {
    mode: 'off' | 'ok' | 'provider';
    readonly calls: { probe: number; cached: number; generate: number };
    readonly scenes: string[];
    readonly made: Set<string>;
  };
  /** How many fixture photos the dealer page lists (fixturePhotoUrl(1..n)). 0, the default: none, as before. */
  dealerPhotos: number;
  /** Paths the PICTURE_HOST stand-in was asked for, in order (no query). */
  readonly pictureHits: string[];
  /**
   * Each person's own inbox, threads, selling list and item pages (task fbw-1; see account-market.ts), keyed by
   * FakeUser.id. Empty, the default: none, and every page answers exactly as before.
   */
  readonly accounts: Map<string, FakeAccountMarket>;
  /**
   * D49 Phase 1 pages (task wkr-phase1-saves-groups-operator; see phase1.ts): vehicle search, item pages with Save,
   * groups. null, the default: none, and every page answers exactly as before.
   */
  phase1: FakePhase1 | null;
  close(): Promise<void>;
}

/**
 * TEST FIXTURE dealer site: a Dealer.com-shaped vehicle page the Store build of the extension reads (task store-ui-operator).
 * Mapped to the fake by fakeLaunchArgsWithStore. Not a real dealer, not Dealer.com's markup: only the two hooks the
 * extension looks for (the ws-vehicle-title widget and window.DDC).
 */
export const DEALER_HOST = 'www.fixture-dealer.test';
export const DEALER_ORIGIN = `https://${DEALER_HOST}`;
export const DEALER_VDP_PATH = '/used/Honda/2021-Honda-Accord-fixture.htm';
/** The one vehicle the fixture dealer page shows. Year and make are among the fake create page's options. */
export const FIXTURE_VEHICLE = {
  vin: '1M8GDM9AXKP042788',
  stockNumber: 'FX1001',
  year: 2021,
  make: 'Honda',
  model: 'Accord',
  odometer: 12345,
  askingPrice: 18995,
} as const;

/**
 * TEST FIXTURE photo host: the Store reads dealer photos only from https://pictures.dealer.com, paths
 * /{letter}/{account}/..., so the fixture photos live there (mapped to the fake by fakeLaunchArgsWithStore). Each one
 * is a noisy picture, so the Store's already-clean check never skips it.
 */
export const PICTURE_HOST = 'pictures.dealer.com';
export const fixturePhotoUrl = (n: number) => `https://${PICTURE_HOST}/f/fixturesite/${n}/fixture${n}x.jpg`;
const FIXTURE_PHOTO_PATH = /^\/f\/fixturesite\/(\d+)\/fixture\d+x\.jpg$/;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
/** An 8-bit RGBA PNG; pixel(x, y) gives [r, g, b, a]. */
function fixturePng(w: number, h: number, pixel: (x: number, y: number) => readonly number[]): Buffer {
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    for (let x = 0; x < w; x++) Buffer.from(pixel(x, y)).copy(raw, row + 1 + x * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const fixturePhotos = new Map<number, Buffer>();
function fixturePhoto(n: number): Buffer {
  let photo = fixturePhotos.get(n);
  if (!photo) {
    let seed = n * 2654435761;
    const next = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) & 0xff;
    photo = fixturePng(320, 240, () => [next(), next(), next(), 255]);
    fixturePhotos.set(n, photo);
  }
  return photo;
}
/** The fake's outline: an opaque ellipse in the middle, clear around it. */
const FIXTURE_CUTOUT = fixturePng(64, 48, (x, y) => [0, 0, 0, ((x - 32) / 22) ** 2 + ((y - 24) / 14) ** 2 <= 1 ? 255 : 0]).toString('base64');
/** The fake's painted scene: a plain gradient. */
const FIXTURE_BACKGROUND = fixturePng(64, 48, (x, y) => [90 + x, 120 + y, 160, 255]).toString('base64');

const dealerVdpPage = (photos: number) => `<!doctype html><html><head><meta charset=utf-8><title>2021 Honda Accord (fixture dealer)</title>
<script>window.DDC=${JSON.stringify({
  siteSettings: { siteId: 'fixture-site', pageAlias: 'VEHICLE_DETAILS' },
  dataLayer: {
    vehicles: [
      {
        vin: FIXTURE_VEHICLE.vin,
        uuid: 'fixture-uuid-1',
        stockNumber: FIXTURE_VEHICLE.stockNumber,
        inventoryType: 'used',
        modelYear: FIXTURE_VEHICLE.year,
        make: FIXTURE_VEHICLE.make,
        model: FIXTURE_VEHICLE.model,
        trim: 'EX',
        odometer: FIXTURE_VEHICLE.odometer,
        askingPrice: FIXTURE_VEHICLE.askingPrice,
        exteriorColor: 'Blue',
        normalFuelType: 'Gasoline',
        transmission: 'Automatic',
        images: Array.from({ length: photos }, (_, i) => ({ uri: fixturePhotoUrl(i + 1), provider: 'ACTUAL_PHOTO' })),
      },
    ],
  },
})};</script></head><body>
<div data-widget-name="ws-vehicle-title"><h1>2021 Honda Accord EX</h1></div>
<p>Fixture dealer vehicle page. Not a real dealer.</p></body></html>`;

/** TEST FIXTURE license host name the real extension's service worker asks (mapped to the fake by fakeLaunchArgsWithLicense). */
export const LICENSE_HOST = 'example-project-ref.supabase.co';
/** A made-up key the fake license accepts. Not a secret. */
export const LICENSE_FIXTURE_KEY = 'fixture-key-not-a-secret';

export interface FakeLicense {
  /** 'ok': answer by key. 'error500': validate_access_key answers 500. */
  mode: 'ok' | 'error500';
  /** validate_access_key calls. */
  calls: number;
  /** key_refusal calls. */
  refusalCalls: number;
  /** A request body carried a non-empty p_key. */
  keyInBody: boolean;
  /** A request URL carried the fixture key or a p_key parameter. */
  keyInUrl: boolean;
  /** Keys that validate as refused and whose refusal reason is "ended". */
  readonly revoked: Set<string>;
}

export interface FakeMarket {
  /** What Publish does: 'success' shows the published page, 'silent' shows nothing, 'alert' shows an error. */
  publishMode: 'success' | 'silent' | 'alert';
  /** Titles posted to /__fake/publish, one per call. */
  readonly publishes: string[];
  /** Listings shown on /marketplace/you/selling (added in 'success' and 'silent'). */
  readonly listings: FakeListing[];
  /** Texts posted to /__fake/reply. */
  readonly replies: string[];
  /**
   * cty-2: what the create page's Location field held at Next, one per /__fake/publish call (null when none was sent).
   */
  readonly publishLocations: (string | null)[];
  /**
   * cty-2: the Location autocomplete. 'normal': picking a suggestion writes its first line into the field. 'wrong-pick':
   * picking any suggestion leaves FAKE_LOCATION_DEFAULT in the field (a form that shows another city than the one picked).
   * 'covered' (#374, live 2026-12-09 TimeoutError before Publish): a see-through layer over the Location field takes
   * every click, so a click on the field never lands. 'redraw' (#374, live 2026-12-09 23:02Z 'Element is not attached to
   * the DOM'): the first list keeps moving and is then replaced by a new, still one, so a click that waits on an option
   * of the first list loses it. 'town-only' (#413, live 2026-12-09 and 12-10): typed text with a comma brings no list,
   * the town alone does, drawn nested, with the entries the live form offered for Fairview (FAKE_LOCATION_LIVE).
   * #423 (why a pick ended): 'bare-options': the suggestions are drawn outside any role=listbox, so the step reads no
   * options. 'option-covered': a see-through layer over the open list takes every click, so a click on a suggestion
   * never lands. 'late': the list comes 1.5 s after the last key instead of 150 ms.
   */
  locationMode: 'normal' | 'wrong-pick' | 'nested' | 'covered' | 'redraw' | 'town-only' | 'bare-options' | 'option-covered' | 'late';
  /**
   * #374 (live 2026-12-09 23:03Z): 'required' adds the Exterior color and Interior color dropdowns, and Next stays
   * aria-disabled until both show a color, as on the real form. 'none' (default): the form without them.
   */
  colorMode: 'none' | 'required';
}

/** cty-2: the city the fake create page's Location field shows before anyone types (the account's own city). */
export const FAKE_LOCATION_DEFAULT = 'Springfield, Illinois';
/** cty-2: the suggestions the fake Location field offers: a typed text shows every city that holds it (case and accents ignored). */
export const FAKE_LOCATION_CITIES = ['Austin, Texas', 'Austin, Minnesota', 'Dallas, Texas', 'San José, California', 'Springfield, Illinois', 'Springfield, Missouri'] as const;
/** #413: what the live form offered for "Fairview" (read 2026-12-09 and 12-10), first and second line, in its order. Shown in 'town-only'. */
export const FAKE_LOCATION_LIVE = [
  ['Fairview', 'Fairview, TX · 812 people checked in here'],
  ['Fairview, Texas', 'City'],
  ['Fairview, KY', 'Fairview, KY · 3,860 people checked in here'],
  ['Downtown Fairview', 'Downtown Fairview, TX · 8,031 people checked in here'],
  ['Fairview, PA', 'Fairview, PA · 635 people checked in here'],
] as const;

/** One fake listing. Price and mileage are what the create page's boxes held at Next (digits only); unset shows the defaults. */
export interface FakeListing {
  id: string;
  title: string;
  price?: number;
  mileage?: number;
  /**
   * Task str-9: the card shows Facebook's account-level identity hold above the title, as seen live on 2026-11-20
   * (FAKE_IDENTITY_HOLD_TEXT, with a link the operator must never follow: FAKE_IDENTITY_HOLD_PATH).
   */
  identityHold?: boolean;
  /** Task str-10, realSellingPage only: the card shows FAKE_RENEW_TIP above the title. */
  renewTip?: boolean;
  /** Task str-10, realSellingPage only: the status line (default "Active · Listed on 11/19"). */
  status?: string;
}

/** The blue info line seen live on a held card of the owner's selling page (2026-11-20, task str-9). */
export const FAKE_IDENTITY_HOLD_TEXT = 'Confirm your identity to publish this and any future listings';
/** Where the fake notice's link points; the operator never opens it (tests count requests to it). */
export const FAKE_IDENTITY_HOLD_PATH = '/__fake/identity-confirm';

/**
 * The Store build's colleague registry (its src/background/registry.ts), answered by the license host. A call with a key
 * other than the fixture key (or a revoked one) is refused the way the real functions refuse it. Keys are never kept.
 */
export interface FakeRegistry {
  /** record_fill: 'clear' no colleague, 'collision-posted' / 'collision-filled' one colleague, 'fail' a 500. */
  recordFillMode: 'clear' | 'collision-posted' | 'collision-filled' | 'fail';
  /** mark_posted: 'ok' answers true, 'fail' answers false. */
  markPostedMode: 'ok' | 'fail';
  /** record_fill calls with the fixture key: the VIN and the price sent. */
  readonly fills: { vin: string; price: number | null }[];
  /** VINs mark_posted answered true for. */
  readonly posted: string[];
  /** VINs clear_post was called for. */
  readonly cleared: string[];
  /** sold_listings calls. */
  soldCalls: number;
}

const MARKET_PRICE = '$15,000';
const MARKET_MILES = 'Driven 1,000 miles';
const usd = (n: number | undefined) => (n === undefined ? MARKET_PRICE : `$${n.toLocaleString('en-US')}`);
const miles = (n: number | undefined) => (n === undefined ? MARKET_MILES : `Driven ${n.toLocaleString('en-US')} miles`);
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** The digits of a box's text as a number, or undefined (empty, not a string, or absurdly long). */
const digits = (v: unknown): number | undefined => {
  if (typeof v !== 'string') return undefined;
  const d = v.replace(/[^0-9]/g, '');
  return d && d.length <= 9 ? Number(d) : undefined;
};

// SYNTHETIC create page (ported from the extension repo's runner-e2e.mjs). Not Facebook's markup, but its shape as the
// Store finds fields (task str-7): the label word sits in nested spans after a decorative empty span, so "the first span"
// is not the label, and a dropdown shows its value as text inside the combobox (no marker class). Publish posts the
// title to /__fake/publish first, then shows the outcome the mode asks for.
const combo = (l: string, o: string[]) =>
  `<label role="combobox" data-opts='${JSON.stringify(o)}'><div><div><span dir="auto"><span>${l}</span></span></div><div><span dir="auto" data-fake-value></span></div></div><i aria-hidden="true"></i></label>`;
const text = (l: string, tag: 'input' | 'textarea' = 'input') =>
  `<label><span aria-hidden="true"></span><div><span dir="auto"><span>${l}</span></span></div><div>${tag === 'input' ? '<input type="text">' : '<textarea></textarea>'}</div></label>`;
// cty-2: a Location field after Vehicle type, prefilled with the account's city, with an autocomplete: typing shows a
// role=listbox of role=option suggestions (first line the city, second line a hint) after a short delay; a click on one
// writes its city into the field. SYNTHETIC: Facebook's real Location field is UNVERIFIED. The Store never fills it, and
// the fake counts input events in window.__locationInputs so a test can see that nobody typed there.
const locationField = `<label><span aria-hidden="true"></span><div><span dir="auto"><span>Location</span></span></div><div><input type="text" role="combobox" aria-autocomplete="list" value="${escapeHtml(FAKE_LOCATION_DEFAULT)}"></div></label>`;
/** #374: the colors Facebook's two color dropdowns offer (the Store's own list, queue-*.js Xc @0d14a5c). */
const FAKE_COLORS = ['Black', 'Blue', 'Brown', 'Gold', 'Green', 'Gray', 'Pink', 'Purple', 'Red', 'Silver', 'Orange', 'White', 'Yellow', 'Charcoal', 'Off white', 'Tan', 'Beige', 'Burgundy', 'Turquoise'];
const createPage = (variant: string, locationMode = 'normal', colorMode = 'none') => `<!doctype html><html><head><meta charset=utf-8><title>Create</title></head><body>
<div role="main" id="m"><div id="form">
${combo('Vehicle type', ['Car/Truck'])}${locationField}${combo('Year', ['2021', '2020', '2019'])}${combo('Make', ['Honda', 'Toyota'])}
${text('Model')}${text('Mileage')}${text('Price')}${colorMode === 'required' ? combo('Exterior color', FAKE_COLORS) + combo('Interior color', FAKE_COLORS) : ''}${text('Description', 'textarea')}
<input type="file" accept="image/*" multiple>
<div role="button" aria-label="Next" tabindex="0">Next</div></div></div>
<script>
const variant=${JSON.stringify(variant)};
const locationMode=${JSON.stringify(locationMode)};
const colorMode=${JSON.stringify(colorMode)};
const cities=${JSON.stringify(FAKE_LOCATION_CITIES)}.map(c=>[c,'City']).concat(locationMode==='town-only'?${JSON.stringify(FAKE_LOCATION_LIVE)}:[]);
let title='',mileage='',price='',where=null;
const loc=[...document.querySelectorAll('label')].find(l=>[...l.querySelectorAll('span')].some(s=>s.textContent.trim()==='Location')).querySelector('input');
if(locationMode==='covered'){const r=loc.getBoundingClientRect();const c=document.createElement('div');c.setAttribute('data-fake-cover','');
  c.style.cssText='position:absolute;left:'+(r.left+scrollX-4)+'px;top:'+(r.top+scrollY-4)+'px;width:'+(r.width+8)+'px;height:'+(r.height+8)+'px;background:transparent;z-index:9';document.body.appendChild(c);}
const fold=s=>s.normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();
let locTimer=0;window.__locationInputs=0;
loc.addEventListener('input',()=>{window.__locationInputs++;clearTimeout(locTimer);
  document.querySelectorAll('[data-fake-location-list]').forEach(x=>x.remove());
  const q=fold(loc.value);if(!q||(locationMode==='town-only'&&q.includes(',')))return;
  locTimer=setTimeout(()=>{const lb=document.createElement('ul');if(locationMode!=='bare-options')lb.setAttribute('role','listbox');lb.setAttribute('data-fake-location-list','');
    cities.filter(([c])=>fold(c).includes(q)).forEach(([c,second])=>{const o=document.createElement('li');o.setAttribute('role','option');
      // 'nested': as the real form draws it (seen live 2026-12-04), an option inside the option, with the same text.
      o.innerHTML=locationMode==='nested'||locationMode==='town-only'?'<div role="option"><div><span dir="auto"></span></div><div><span dir="auto">City</span></div></div>':'<div><span dir="auto"></span></div><div><span dir="auto">City</span></div>';[c,second].forEach((t,n)=>{o.querySelectorAll('span')[n].textContent=t;});
      o.addEventListener('click',()=>{loc.value=locationMode==='wrong-pick'?${JSON.stringify(FAKE_LOCATION_DEFAULT)}:c;lb.remove();});lb.appendChild(o);});
    document.body.appendChild(lb);
    if(locationMode==='option-covered'){const r=lb.getBoundingClientRect();const c=document.createElement('div');c.setAttribute('data-fake-location-list','');
      c.style.cssText='position:absolute;left:'+(r.left+scrollX-4)+'px;top:'+(r.top+scrollY-4)+'px;width:'+(r.width+8)+'px;height:'+(r.height+8)+'px;background:transparent;z-index:9';document.body.appendChild(c);}
    if(locationMode==='redraw'&&!window.__locationRedrawn){window.__locationRedrawn=1;let n=0;lb.style.position='relative';
      let moving=true;const step=()=>{if(!moving)return;lb.style.left=(++n%4)*40+'px';requestAnimationFrame(step);};step();
      setTimeout(()=>{moving=false;const still=lb.cloneNode(true);still.style.left='0px';
        [...still.children].forEach(o=>o.addEventListener('click',()=>{loc.value=o.querySelector('span').textContent;still.remove();}));lb.replaceWith(still);},600);}
    },locationMode==='late'?1500:150);});
const nextButton=document.querySelector('[aria-label=Next]');
function nextState(){if(colorMode!=='required')return;
  const ok=['Exterior color','Interior color'].every(n=>[...document.querySelectorAll('label[role=combobox]')].some(l=>l.querySelector('span').textContent.trim()===n&&l.querySelector('[data-fake-value]').textContent));
  if(ok)nextButton.removeAttribute('aria-disabled');else nextButton.setAttribute('aria-disabled','true');}
nextState();
document.querySelectorAll('label[role=combobox]').forEach(l=>l.addEventListener('click',()=>{
  document.querySelectorAll('[role=listbox]').forEach(x=>x.remove());
  const lb=document.createElement('div');lb.setAttribute('role','listbox');
  JSON.parse(l.dataset.opts).forEach(t=>{const o=document.createElement('div');o.setAttribute('role','option');o.textContent=t;
    o.addEventListener('click',()=>{l.querySelector('[data-fake-value]').textContent=t;lb.remove();nextState();});lb.appendChild(o);});
  document.body.appendChild(lb);}));
nextButton.addEventListener('click',()=>{
  if(nextButton.getAttribute('aria-disabled')==='true')return;
  const vs=[...document.querySelectorAll('label[role=combobox] [data-fake-value]')].map(s=>s.textContent);
  const model=document.querySelector('label input[type=text]:not([role=combobox])');
  title=[vs[1],vs[2],model&&model.value].filter(Boolean).join(' ');
  const boxes=[...document.querySelectorAll('label input[type=text]:not([role=combobox])')];
  mileage=boxes[1]?boxes[1].value:'';price=boxes[2]?boxes[2].value:'';where=loc.value;
  history.pushState({}, '', '/marketplace/create/vehicle?step=audience');
  document.getElementById('m').innerHTML='<div role="button" aria-label="Publish" tabindex="0">Publish</div>';
  document.querySelector('[aria-label=Publish]').addEventListener('click',()=>setTimeout(async()=>{
    try{await fetch('/__fake/publish',{method:'POST',body:JSON.stringify({title,mileage,price,location:where})});}catch(e){}
    if(variant==='success'){history.replaceState({}, '', '/marketplace/you/selling');document.getElementById('m').textContent='Listing published';}
    else if(variant==='alert'){const a=document.createElement('div');a.setAttribute('role','alert');a.textContent='Something went wrong. Try again.';document.getElementById('m').appendChild(a);}
  },300));});
</script></body></html>`;

// GENERATED selling page: one card per listing, the way bridgePage.readSellingCards models it.
// The item page shows no "Seller's description": the bridge tests compare an observed description with the package's.
// A card with identityHold carries the notice as plain text (no span[dir="auto"]), so the card's lines stay the same.
export const sellingPage = (listings: readonly FakeListing[]) =>
  `<!doctype html><html><head><meta charset=utf-8><title>Selling</title></head><body><div role="main">${
    listings.length
      ? listings
          .map(
            (l) =>
              `<div>${l.identityHold ? `<div class="notice">${FAKE_IDENTITY_HOLD_TEXT} <a href="${FAKE_IDENTITY_HOLD_PATH}">Confirm</a></div>` : ''}<a href="/marketplace/item/${l.id}/"><span dir="auto">${escapeHtml(l.title)}</span><span dir="auto">${usd(l.price)}</span></a></div>`,
          )
          .join('')
      : '<div><span dir="auto">No listings</span></div>'
  }<div><a href="/marketplace/item/999000000000001/"><span dir="auto">1999 Unrelated Fixture Wagon</span><span dir="auto">$1,000</span></a></div></div></body></html>`;

/** Task str-10: the account's own Marketplace profile path the real-shape selling page links to (made up digits). */
export const FAKE_PROFILE_PATH = '/marketplace/profile/100012345678/';
export const FAKE_RENEW_TIP = 'Tip: Renew your listing?';

/**
 * Task str-10: the selling page in the shape seen live on 2026-11-20 (worker 0.1.0-b4d3e79, the owner's account, list
 * view): NO item link in the main region. Each card: a photo, an optional blue notice line (the identity hold or the
 * renew tip), the title, the price, the status line, "Listed on Marketplace · 0 clicks on listing" and the buttons Mark
 * as sold, Promote now, Share and More. A right column ("Marketplace profile", "<n> active listings" and a "Promote your
 * listings" ad preview repeating the first title and price, with no "Listed on" line) sits inside the main region here
 * (the harder case). The only Marketplace links are /marketplace/, /marketplace/create/, the profile and /boost/.
 */
export const realSellingPage = (listings: readonly FakeListing[], opts: { adPreview?: boolean; profilePath?: string | null } = {}) => {
  const line = (t: string) => `<div><span dir="auto">${escapeHtml(t)}</span></div>`;
  const button = (label: string, text = label) => `<div role="button" tabindex="0" aria-label="${label}"><span dir="auto">${escapeHtml(text)}</span></div>`;
  const cards = listings
    .map((l) => {
      const notice = l.identityHold ? line(FAKE_IDENTITY_HOLD_TEXT) : l.renewTip ? line(FAKE_RENEW_TIP) : '';
      return (
        `<div class="card"><div class="photo"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div><div class="body">${notice}` +
        `${line(l.title)}${line(usd(l.price))}${line(l.status ?? 'Active · Listed on 11/19')}${line('Listed on Marketplace · 0 clicks on listing')}` +
        `<div class="actions">${button('Mark as sold')}${button('Promote now')}${button('Share')}${button('More options', '...')}</div></div></div>`
      );
    })
    .join('');
  const first = listings[0];
  const profile = opts.profilePath === undefined ? FAKE_PROFILE_PATH : opts.profilePath;
  const side =
    `<div class="side">${profile ? `<a href="${profile}"><span dir="auto">Marketplace profile</span></a>` : ''}${line(`${listings.length} active listings`)}` +
    (opts.adPreview !== false && first
      ? `<div class="ad">${line('Promote your listings')}<img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">${line(first.title.toLowerCase().replace(/^(\d+ \w)/, (s) => s.toUpperCase()))}${line(usd(first.price))}${button('Promote now')}</div>`
      : '') +
    `</div>`;
  return (
    `<!doctype html><html><head><meta charset=utf-8><title>Selling</title></head><body><div role="main"><div class="layout">` +
    `<div class="list"><h1><span dir="auto">Selling</span></h1><a href="/marketplace/"><span dir="auto">Marketplace</span></a><a href="/marketplace/create/"><span dir="auto">Create new listing</span></a>` +
    `<h2><span dir="auto">Your listings</span></h2><div role="listitem">${cards || line('No listings')}</div><a href="/marketplace/boost/"><span dir="auto">Boost</span></a></div>` +
    `${side}</div></div></body></html>`
  );
};

/** Task str-10: the account's own Marketplace profile page, its listings as item-link cards (the bridge's shape). */
export const profilePage = (listings: readonly FakeListing[]) =>
  `<!doctype html><html><head><meta charset=utf-8><title>Profile</title></head><body><div role="main"><h1><span dir="auto">Marketplace profile</span></h1>${listings
    .map((l) => `<div><a href="/marketplace/item/${l.id}/"><img alt=""><span dir="auto">${escapeHtml(l.title)}</span><span dir="auto">${usd(l.price)}</span></a></div>`)
    .join('')}</div></body></html>`;

const itemPage = (l: FakeListing) =>
  `<!doctype html><html><head><meta charset=utf-8><title>Item</title></head><body><div role="main"><h1 dir="auto">${escapeHtml(l.title)}</h1><span dir="auto">${usd(l.price)}</span><span dir="auto">${miles(l.mileage)}</span><span dir="auto">Make</span><span dir="auto">${escapeHtml(l.title.split(' ')[1] ?? '')}</span><span dir="auto">Model</span><span dir="auto">${escapeHtml(l.title.split(' ')[2] ?? '')}</span></div></body></html>`;

// INJECTED TEST BEHAVIOUR, not Facebook's (ported from runner-e2e.mjs; Enter also posts the text to /__fake/reply).
const INJECT = `<script>(function(){
const main=document.querySelector('[role=main]');
const comp=document.querySelector('[contenteditable=true][role=textbox]');
const head=document.querySelector('[aria-label^="Conversation titled "]');
let dock=head.parentElement;while(dock&&!dock.contains(comp))dock=dock.parentElement;
const parent=dock.parentElement,next=dock.nextSibling;
const [buyer,ltitle]=head.getAttribute('aria-label').replace('Conversation titled ','').split(' \\u00b7 ');
comp.innerHTML='';
const rows=[...main.querySelectorAll('div[role=button]')].filter(e=>e.querySelectorAll('span[dir=auto]').length>=3);
const target=rows.filter(e=>/^Buyer 2/.test(e.textContent.trim())).sort((a,b)=>a.textContent.length-b.textContent.length)[0];
rows.forEach(e=>{if(e!==target&&!e.contains(target)&&!target.contains(e))e.remove();});
const ls=[...target.querySelectorAll('span[dir=auto]')].filter(s=>!s.parentElement.closest('span[dir=auto]'));
ls[0].textContent=buyer+' \\u00b7 '+ltitle;ls[ls.length-1].textContent='9:15 AM';
dock.remove();
target.addEventListener('click',()=>{if(!dock.isConnected)parent.insertBefore(dock,next&&next.parentNode===parent?next:null);});
document.addEventListener('click',e=>{const b=e.target.closest&&e.target.closest('[role=button][aria-label="Close chat"]');if(b&&dock.contains(b))dock.remove();},true);
comp.addEventListener('keydown',e=>{if(e.key!=='Enter')return;const t=comp.textContent;if(!t.trim())return;e.preventDefault();
 try{fetch('/__fake/reply',{method:'POST',body:JSON.stringify({text:t})});}catch(x){}
 const bs=[...dock.querySelectorAll('[role=button][aria-label^="Enter, Message sent "]')];const last=bs[bs.length-1];
 const n=(bs[1]||bs[0]).cloneNode(true);n.setAttribute('aria-label','Enter, Message sent 9:16 AM by You: '+t);n.textContent=t;
 last.parentNode.insertBefore(n,last.nextSibling);comp.innerHTML='';});
})();</script>`;

const THREAD_HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), 'thread.html');

const TWO_FACTOR_PAGE = (failed: boolean) =>
  page(
    'Enter code (fake)',
    `<h1 data-testid="fake-two-factor">Fake two-factor code</h1>${failed ? '<p>Wrong code</p>' : ''}
  <form method="post" action="${TWO_FACTOR_SUBMIT}">
    <input id="approvals_code" name="approvals_code" autocomplete="off" style="width:300px;height:30px">
    <button id="checkpointSubmitButton" type="submit" style="width:300px;height:30px">Continue</button>
  </form>`,
  );

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

/**
 * #493: the colour the fake news feed (home page) fills the whole window with, so a test can decode every picture the
 * worker sent and prove none of them showed the feed. Made up; Facebook's real feed looks nothing like it.
 */
export const FAKE_FEED_COLOUR = { css: '#ff00ff', r: 255, g: 0, b: 255 } as const;

/**
 * The fake news feed (/ with a session, and /home.php): the whole window in FAKE_FEED_COLOUR, plus a focused box that
 * says on the console when anything is typed into it ("feed-typed"), so a test hears input that reached the page.
 */
function feedPage(extra = ''): string {
  return page(
    'Home (fake)',
    `<style>html,body{margin:0;min-height:100%;background:${FAKE_FEED_COLOUR.css}}</style><h1 data-testid="fake-home">Home</h1>${extra}` +
      '<input id="feed-box" autofocus autocomplete="off" style="width:300px;height:30px">' +
      '<script>const fb=document.getElementById("feed-box");fb.focus();fb.addEventListener("input",()=>console.log("feed-typed"))</script>',
  );
}

/**
 * The fake password-recovery pages (/recover/initiate, /recover/code, /recover/password): one page with a focused box
 * that says on the console when anything is typed into it ("recover-typed"), so a test hears input that reached it.
 */
const RECOVER_PAGE = page(
  'Find your account (fake)',
  '<h1 data-testid="fake-recover">Find your account</h1>' +
    '<input id="recover-box" autofocus autocomplete="off" style="width:300px;height:30px">' +
    '<script>const rb=document.getElementById("recover-box");rb.focus();rb.addEventListener("input",()=>console.log("recover-typed"))</script>',
);

const LOGIN_PAGE = page(
  'Log in (fake)',
  `<h1 data-testid="fake-login">Fake Facebook log in</h1>
  <form method="post" action="/login/device-based/regular/login/">
    <input id="email" name="email" autocomplete="off" style="width:300px;height:30px">
    <input id="pass" name="pass" type="password" autocomplete="off" style="width:300px;height:30px">
    <button id="loginbutton" type="submit" style="width:300px;height:30px">Log in</button>
  </form>
  <p><a id="popup" href="#" onclick="window.open('https://www.facebook.com/help/'); return false;">popup</a></p>
  <p><a id="noopener" href="https://www.facebook.com/help/" target="_blank" rel="noopener">new tab</a></p>
  <p><a id="foreign" href="https://foreign.example/phish">foreign site</a></p>
  <p><a id="plain-http" href="http://www.facebook.com/login/">plain http</a></p>
  <p><a id="mobile" href="https://m.facebook.com/login/">mobile site</a></p>
  <p><a id="redirect-out" href="/out">same site, then another site</a></p>
  <p><img id="cdn-image" alt="" src="https://cdn.fake-cdn.test/pixel.gif" width="1" height="1"></p>`,
);

/** The fake's own session cookie name. Made up: not a Facebook cookie. */
export const SESSION_COOKIE = 'fake_session';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

/**
 * A throwaway self-signed certificate for one host name (www.facebook.com by default), made with openssl through bash
 * (Git Bash on Windows). TEST FIXTURE: the name is checked so it cannot break the openssl config. Its subject says so:
 * "www.facebook.com (TEST FIXTURE, not Facebook)" for the fake Facebook, "<host> (TEST FIXTURE)" for any other name.
 */
export async function throwawayCertificate(hostname = 'www.facebook.com', extraHosts: readonly string[] = []): Promise<{ key: string; cert: string }> {
  if (!/^[a-z0-9.-]+$/.test(hostname)) throw new Error('throwawayCertificate: host name must be plain letters, digits, dots and dashes');
  for (const h of extraHosts) if (!/^[a-z0-9.-]+$/.test(h)) throw new Error('throwawayCertificate: host name must be plain letters, digits, dots and dashes');
  const sans = [hostname, ...extraHosts].map((h) => `DNS:${h}`).join(',');
  const label = hostname === 'www.facebook.com' ? 'TEST FIXTURE, not Facebook' : 'TEST FIXTURE';
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-fbfake-'));
  try {
    const script = [
      'set -euo pipefail',
      'dir="$1"',
      'host="$2"',
      'label="$3"',
      'sans="$4"',
      'printf "[req]\\ndistinguished_name = dn\\nprompt = no\\n[dn]\\nCN = %s (%s)\\n[v3]\\nbasicConstraints = critical, CA:FALSE\\nsubjectAltName = %s\\n" "$host" "$label" "$sans" >"$dir/fake.cnf"',
      'openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -days 2 -config "$dir/fake.cnf" -extensions v3 -keyout "$dir/fake.key" -out "$dir/fake.crt" 2>"$dir/openssl.log"',
    ].join('\n');
    await execFileAsync(findBash(), ['-c', script, 'fbfake', bashPath(dir), hostname, label, sans]);
    return { key: readFileSync(path.join(dir, 'fake.key'), 'utf8'), cert: readFileSync(path.join(dir, 'fake.crt'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface FakeFacebookOptions {
  /**
   * The people the fake knows (task e2e-3). Absent: FAKE_FB_USER only, exactly as before. Given: these people only; a
   * session belongs to the person who signed in, /me in 'session' mode answers with that person's profile (or their
   * code page or security check), and the session also sets USER_ID_COOKIE and shows the numeric id on the home page.
   */
  users?: readonly FakeUser[];
  /** The `sites` the fake license answers for the fixture key. Absent: none, exactly as before. */
  licenseSites?: readonly { origin: string; platform: 'dealercom' }[];
}

export async function startFakeFacebook(opts: FakeFacebookOptions = {}): Promise<FakeFacebook> {
  const fake: FakeFacebook = {
    url: '',
    port: 0,
    meMode: 'session',
    signedIn: false,
    hits: [],
    logins: 0,
    outsideHits: [],
    holdLogin: false,
    releaseHeld: () => undefined,
    logOutEveryone: () => undefined,
    meAnswers: [],
    codeTries: 0,
    certPem: '',
    license: { mode: 'ok', calls: 0, refusalCalls: 0, keyInBody: false, keyInUrl: false, revoked: new Set<string>() },
    market: { publishMode: 'success', publishes: [], listings: [], replies: [], publishLocations: [], locationMode: 'normal', colorMode: 'none' },
    registry: { recordFillMode: 'clear', markPostedMode: 'ok', fills: [], posted: [], cleared: [], soldCalls: 0 },
    describe: { text: null, calls: 0 },
    dealerHits: [],
    editPhoto: { mode: 'off', calls: { probe: 0, cached: 0, generate: 0 }, scenes: [], made: new Set<string>() },
    dealerPhotos: 0,
    pictureHits: [],
    accounts: new Map<string, FakeAccountMarket>(),
    phase1: null,
    close: async () => undefined,
  };
  let nextListingId = 100000000000000;
  const people: readonly FakeUser[] = opts.users ?? [FAKE_FB_USER];
  const multi = opts.users !== undefined;
  /** Session token -> the person it belongs to. */
  const sessions = new Map<string, FakeUser>();
  /** Token of a right password still waiting for its code -> the person. */
  const pending = new Map<string, FakeUser>();
  const held: (() => void)[] = [];
  fake.releaseHeld = () => {
    fake.holdLogin = false;
    for (const release of held.splice(0)) release();
  };
  fake.logOutEveryone = () => {
    sessions.clear();
    pending.clear();
  };
  const cookie = (req: IncomingMessage, name: string): string | null => {
    for (const c of (req.headers.cookie ?? '').split(/;\s*/)) if (c.startsWith(`${name}=`)) return c.slice(name.length + 1);
    return null;
  };
  const sessionUser = (req: IncomingMessage): FakeUser | null => sessions.get(cookie(req, SESSION_COOKIE) ?? '') ?? null;
  const pendingUser = (req: IncomingMessage): FakeUser | null => pending.get(cookie(req, PENDING_COOKIE) ?? '') ?? null;
  /** Hands out a session. A lasting cookie (Max-Age), so it is kept in the profile folder across a browser restart. */
  const startSession = (res: ServerResponse, user: FakeUser) => {
    fake.signedIn = true;
    const token = randomBytes(16).toString('hex');
    sessions.set(token, user);
    const cookies = [`${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400`];
    if (multi) cookies.push(`${USER_ID_COOKIE}=${user.id}; Path=/; Secure; SameSite=Lax; Max-Age=86400`, `${PENDING_COOKIE}=; Path=/; Secure; Max-Age=0`);
    res.setHeader('set-cookie', cookies);
    redirect(res, user.checkpoint ? '/checkpoint/1501092823525282/' : '/');
  };
  /**
   * The license host. Only the Origin and Host headers are looked at; no other request header is read, kept or logged
   * (the real extension sends its anon key there). The fixture key is compared and never stored.
   */
  const handleLicense = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const origin = req.headers.origin ?? '';
    const cors: Record<string, string> = { vary: 'Origin' };
    if (origin.startsWith('chrome-extension://')) {
      cors['access-control-allow-origin'] = origin;
      cors['access-control-allow-methods'] = 'POST';
      cors['access-control-allow-headers'] = 'apikey, authorization, content-type, x-client-info, prefer, accept-profile, content-profile';
    }
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return void res.end();
    }
    if (url.pathname === '/functions/v1/edit-photo' && req.method === 'POST') {
      const edit = fake.editPhoto;
      if (edit.mode === 'off') return json(404, { message: 'not found' });
      let b: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(await readBody(req));
        if (parsed && typeof parsed === 'object') b = parsed as Record<string, unknown>;
      } catch {
        // no usable body
      }
      if (b['p_key'] !== LICENSE_FIXTURE_KEY || fake.license.revoked.has(LICENSE_FIXTURE_KEY)) return json(200, { ok: false, reason: 'invalid' });
      if (b['probe'] === true) {
        edit.calls.probe++;
        return json(200, { ok: true, enabled: true, generate: true, cacheOnly: true });
      }
      if (typeof b['job'] === 'string') return json(200, b['cancel'] === true ? { ok: true, pending: true } : { ok: false, reason: 'bad_request' });
      if (typeof b['image'] !== 'string' || typeof b['scene'] !== 'string') return json(200, { ok: false, reason: 'bad_request' });
      const scene = b['scene'];
      edit.scenes.push(scene);
      const made = `${createHash('sha256').update(b['image']).digest('hex')}|${scene}|${typeof b['try'] === 'number' ? b['try'] : 1}`;
      if (b['cacheOnly'] === true) {
        edit.calls.cached++;
        return json(200, edit.made.has(made) ? { ok: true, cutout: FIXTURE_CUTOUT, background: FIXTURE_BACKGROUND } : { ok: true, missing: 'background' });
      }
      edit.calls.generate++;
      if (edit.mode === 'provider') return json(200, { ok: false, reason: 'provider' });
      edit.made.add(made);
      return json(200, { ok: true, cutout: FIXTURE_CUTOUT, background: FIXTURE_BACKGROUND });
    }
    if (url.pathname === '/functions/v1/describe' && req.method === 'POST') {
      fake.describe.calls++;
      if (fake.describe.text === null) return json(404, { message: 'not found' });
      let key = '';
      try {
        const b = JSON.parse(await readBody(req)) as { p_key?: unknown };
        if (typeof b.p_key === 'string') key = b.p_key;
      } catch {
        // no usable body: no key
      }
      if (key === LICENSE_FIXTURE_KEY && !fake.license.revoked.has(key)) return json(200, { ok: true, text: fake.describe.text, model: 'fixture-model', prompt: 'G', lang: 'en' });
      return json(200, { ok: false, reason: 'invalid' });
    }
    const fn = url.pathname.startsWith('/rest/v1/rpc/') ? url.pathname.slice('/rest/v1/rpc/'.length) : '';
    const isValidate = fn === 'validate_access_key';
    const isRefusal = fn === 'key_refusal';
    const isRegistry = fn === 'record_fill' || fn === 'mark_posted' || fn === 'clear_post' || fn === 'sold_listings';
    if (req.method !== 'POST' || (!isValidate && !isRefusal && !isRegistry)) return json(404, { message: 'not found' });
    const lic = fake.license;
    if (url.href.includes(LICENSE_FIXTURE_KEY) || url.search.includes('p_key')) lic.keyInUrl = true;
    let key = '';
    let vin = '';
    let price: number | null = null;
    try {
      const b = JSON.parse(await readBody(req)) as { p_key?: unknown; p_vin?: unknown; p_price?: unknown };
      if (typeof b.p_key === 'string') key = b.p_key;
      if (typeof b.p_vin === 'string') vin = b.p_vin;
      if (typeof b.p_price === 'number' && Number.isFinite(b.p_price)) price = b.p_price;
    } catch {
      // no usable body: no key
    }
    if (key) lic.keyInBody = true;
    if (isRegistry) {
      const reg = fake.registry;
      const keyOk = key === LICENSE_FIXTURE_KEY && !lic.revoked.has(key);
      if (fn === 'sold_listings') {
        reg.soldCalls++;
        return keyOk ? json(200, []) : json(401, { message: 'fixture: key refused' });
      }
      if (!keyOk || !vin) return json(200, fn === 'record_fill' ? { ok: false } : false);
      if (fn === 'record_fill') {
        if (reg.recordFillMode === 'fail') return json(500, { message: 'fixture error' });
        reg.fills.push({ vin, price });
        if (reg.recordFillMode === 'clear') return json(200, { ok: true, others: [] });
        const state = reg.recordFillMode === 'collision-posted' ? 'posted' : 'filled';
        return json(200, { ok: true, others: [{ rep: 'Fixture Colleague', state, at: new Date().toISOString() }] });
      }
      if (fn === 'mark_posted') {
        if (reg.markPostedMode === 'fail') return json(200, false);
        reg.posted.push(vin);
        return json(200, true);
      }
      reg.cleared.push(vin);
      return json(200, true);
    }
    if (isRefusal) {
      lic.refusalCalls++;
      return json(200, lic.revoked.has(key) ? 'ended' : null);
    }
    lic.calls++;
    if (lic.mode === 'error500') return json(500, { message: 'fixture error' });
    if (key === LICENSE_FIXTURE_KEY && !lic.revoked.has(key)) {
      return json(200, [{ rep_name: 'Fixture Rep', dealer_name: 'Fixture Dealer', dealer_id: 'fixture-dealer-1', sites: opts.licenseSites ?? [], lot: false, auto: false }]);
    }
    return json(200, []);
  };
  const certificate = await throwawayCertificate('www.facebook.com', [LICENSE_HOST, DEALER_HOST, PICTURE_HOST]);
  Object.assign(fake, { certPem: certificate.cert });
  const server = createServer(certificate, (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'https://fake.invalid');
      if ((req.headers.host ?? '').replace(/:\d+$/, '') === LICENSE_HOST) return handleLicense(req, res, url);
      if ((req.headers.host ?? '').replace(/:\d+$/, '') === OUTSIDE_HOST) {
        fake.outsideHits.push(`${req.method} ${url.pathname}`);
        return send(res, 200, page('Some other site (fake)', '<h1 data-testid="fake-outside">Some other site</h1><input id="outside-box">'));
      }
      if ((req.headers.host ?? '').replace(/:\d+$/, '') === DEALER_HOST) {
        fake.dealerHits.push(`${req.method} ${url.pathname}`);
        if (req.method === 'GET' && url.pathname === DEALER_VDP_PATH) return send(res, 200, dealerVdpPage(fake.dealerPhotos));
        return send(res, 404, page('Not found (fixture dealer)', '<h1>Not found</h1>'));
      }
      if ((req.headers.host ?? '').replace(/:\d+$/, '') === PICTURE_HOST) {
        fake.pictureHits.push(`${req.method} ${url.pathname}`);
        const n = Number(FIXTURE_PHOTO_PATH.exec(url.pathname)?.[1] ?? 0);
        if (req.method !== 'GET' || n < 1 || n > fake.dealerPhotos) return send(res, 404, page('Not found (fixture photos)', '<h1>Not found</h1>'));
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        return void res.end(fixturePhoto(n));
      }
      fake.hits.push(`${req.method} ${url.pathname}${url.search}`);
      const path = url.pathname;
      if (fake.holdLogin && req.method === 'GET' && path.startsWith('/login')) await new Promise<void>((resolve) => held.push(resolve));
      if (req.method === 'POST' && path === '/login/device-based/regular/login/') {
        const form = new URLSearchParams(await readBody(req));
        fake.logins++;
        // Compared, never stored or logged.
        const user = people.find((p) => form.get('email') === p.email && form.get('pass') === p.password);
        if (!user) return redirect(res, '/login/?failed=1');
        if (user.twoFactorCode === undefined) return startSession(res, user);
        const token = randomBytes(16).toString('hex');
        pending.set(token, user);
        res.setHeader('set-cookie', `${PENDING_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax`);
        return redirect(res, FAKE_TWO_FACTOR_PATH);
      }
      if (req.method === 'POST' && path === TWO_FACTOR_SUBMIT) {
        const form = new URLSearchParams(await readBody(req));
        fake.codeTries++;
        const user = pendingUser(req);
        // Compared, never stored or logged.
        if (user && user.twoFactorCode !== undefined && form.get('approvals_code') === user.twoFactorCode) {
          pending.delete(cookie(req, PENDING_COOKIE)!);
          return startSession(res, user);
        }
        return send(res, 200, TWO_FACTOR_PAGE(true));
      }
      if (path === '/me' || path === '/me/') {
        let mode: MeMode | 'person' = fake.meMode;
        const person = sessionUser(req);
        if (mode === 'session') {
          if (person?.checkpoint) mode = 'checkpoint';
          else if (person) mode = multi ? 'person' : 'vanity';
          else mode = multi && pendingUser(req) ? 'two_step' : 'logged_out';
          fake.meAnswers.push(mode === 'person' ? person!.vanity : mode === 'vanity' ? FAKE_FB_USER.vanity : mode);
        }
        if (mode === 'person') return redirect(res, `/${person!.vanity}`);
        if (mode === 'logged_out') return redirect(res, '/login/?next=https%3A%2F%2Fwww.facebook.com%2Fme');
        if (mode === 'checkpoint') return redirect(res, '/checkpoint/1501092823525282/?next=%2Fme');
        if (mode === 'two_step') return redirect(res, `${FAKE_TWO_FACTOR_PATH}?encrypted_context=x`);
        if (mode === 'vanity') return redirect(res, `/${FAKE_FB_USER.vanity}`);
        if (mode === 'profile_id') return redirect(res, `/profile.php?id=${FAKE_FB_USER.id}`);
        if (mode === 'other_vanity') return redirect(res, '/someone.else.77');
        if (mode === 'home') return redirect(res, '/home.php');
        if (mode === 'foreign') return redirect(res, 'https://foreign.example/landing');
        if (mode === 'outside') return redirect(res, OUTSIDE_LANDING);
        return send(res, 200, page('Me (fake)', '<h1>A page that stays at /me</h1>'));
      }
      if (path === '/' || path === '') {
        const person = sessionUser(req);
        if (!person) return send(res, 200, LOGIN_PAGE);
        if (!multi) return send(res, 200, feedPage());
        if (person.checkpoint) return redirect(res, '/checkpoint/1501092823525282/');
        return send(res, 200, feedPage(`<p>Profile ${person.id}</p>`));
      }
      if (path.startsWith('/login')) return send(res, 200, LOGIN_PAGE);
      if (path.startsWith('/checkpoint')) return send(res, 200, page('Security check (fake)', '<h1 data-testid="fake-checkpoint">Security check</h1>'));
      if (multi && path === FAKE_TWO_FACTOR_PATH) return send(res, 200, TWO_FACTOR_PAGE(false));
      if (path.startsWith('/two_step_verification')) return send(res, 200, page('Two-step (fake)', '<h1>Enter code</h1>'));
      if (path === '/home.php') return send(res, 200, feedPage());
      if (path === '/help/') return send(res, 200, page('Help (fake)', '<h1>Help</h1>'));
      if (path === '/recover' || path.startsWith('/recover/')) return send(res, 200, RECOVER_PAGE);
      // A same-site address that sends the browser on to another site, as a link shim or a hijacked page could.
      if (path === '/out') return redirect(res, OUTSIDE_LANDING);
      if (fake.phase1 && (path.startsWith('/marketplace/') || path.startsWith('/groups/') || path.startsWith('/__fake/phase1/'))) {
        // D49 Phase 1 pages first; anything they do not serve falls through as before.
        const person = sessionUser(req);
        if (!person) return redirect(res, '/login/?next=' + encodeURIComponent(path));
        const profilePath = `/marketplace/profile/${person.id}/`;
        const selling = (own: readonly { id: string; title: string; price: number }[], identityHold: boolean) =>
          realSellingPage(
            own.map((l) => ({ id: l.id, title: l.title, price: l.price, identityHold })),
            { profilePath },
          );
        if (await handlePhase1(req, res, path, person, fake.phase1, readBody, selling)) return;
      }
      if (fake.accounts.size > 0 && (path.startsWith('/marketplace/') || path.startsWith('/messages/') || path.startsWith('/__fake/'))) {
        // Task fbw-1: a signed-in person's own market first; anything it does not serve falls through as before.
        const person = sessionUser(req);
        if (!person) return redirect(res, '/login/?next=' + encodeURIComponent(path));
        const own = fake.accounts.get(person.id);
        if (own && (await handleAccountMarket(req, res, path, own, readBody))) return;
      }
      if (path.startsWith('/marketplace/') || path.startsWith('/__fake/')) {
        if (!sessionUser(req)) return redirect(res, '/login/?next=' + encodeURIComponent(path));
        const m = fake.market;
        if (req.method === 'POST' && path === '/__fake/publish') {
          let title = '';
          let price: number | undefined;
          let mileage: number | undefined;
          let where: string | null = null;
          try {
            const b = JSON.parse(await readBody(req)) as { title?: unknown; price?: unknown; mileage?: unknown; location?: unknown };
            if (typeof b.title === 'string') title = b.title;
            if (typeof b.location === 'string') where = b.location;
            price = digits(b.price);
            mileage = digits(b.mileage);
          } catch {
            // an unparseable body records an empty title
          }
          m.publishes.push(title);
          m.publishLocations.push(where);
          if (m.publishMode !== 'alert') {
            const l: FakeListing = { id: String(++nextListingId), title };
            if (price !== undefined) l.price = price;
            if (mileage !== undefined) l.mileage = mileage;
            m.listings.push(l);
          }
          res.writeHead(204, { 'cache-control': 'no-store' });
          return res.end();
        }
        if (req.method === 'POST' && path === '/__fake/reply') {
          let text = '';
          try {
            const t = (JSON.parse(await readBody(req)) as { text?: unknown }).text;
            if (typeof t === 'string') text = t;
          } catch {
            // an unparseable body records an empty text
          }
          m.replies.push(text);
          res.writeHead(204, { 'cache-control': 'no-store' });
          return res.end();
        }
        if (path.startsWith('/marketplace/create/')) return send(res, 200, createPage(m.publishMode, m.locationMode, m.colorMode));
        if (path.startsWith('/marketplace/you/selling')) return send(res, 200, sellingPage(m.listings));
        const item = /^\/marketplace\/item\/(\d+)\/?$/.exec(path);
        if (item) {
          const l = m.listings.find((x) => x.id === item[1]);
          if (l) return send(res, 200, itemPage(l));
        }
        if (path.startsWith('/marketplace/inbox')) return send(res, 200, readFileSync(THREAD_HTML, 'utf8').replace('</body>', INJECT + '</body>'));
      }
      if (
        path === `/${FAKE_FB_USER.vanity}` ||
        path === '/profile.php' ||
        path === '/someone.else.77' ||
        (multi && people.some((p) => path === `/${p.vanity}`))
      ) {
        return send(res, 200, page('Profile (fake)', '<h1>Profile</h1>'));
      }
      send(res, 404, page('Not found (fake)', '<h1>Not found</h1>'));
    })().catch(() => {
      if (!res.headersSent) send(res, 500, 'fake error');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  Object.assign(fake, {
    url: `https://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        fake.releaseHeld();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  return fake;
}

/** This machine. */
export function isLocalHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** The made-up picture host the fake login page uses, answered by a route below. */
export const FAKE_CDN_HOST = 'cdn.fake-cdn.test';

/**
 * Chromium flags for the TEST LAUNCH ONLY: www.facebook.com and the OUTSIDE_HOST stand-in resolve to the fake on this
 * machine, every other host name resolves to nothing (localhost and 127.0.0.1 excepted). So even a request no route saw
 * (a redirect target) cannot reach a real host. `--no-proxy-server` is required for that promise: with a system proxy
 * (for example a Windows PAC file on 127.0.0.1) Chromium hands the host name to the proxy, the proxy resolves it for
 * real and the resolver rules never apply.
 */
export function fakeLaunchArgs(fake: FakeFacebook): string[] {
  return fakeLaunchArgsForPort(fake.port);
}

/** The same flags from the fake's port alone, for a browser started in another process (worker-preload.ts). */
export function fakeLaunchArgsForPort(port: number): string[] {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('fakeLaunchArgsForPort: not a port');
  return [
    '--no-proxy-server',
    `--host-resolver-rules=MAP www.facebook.com 127.0.0.1:${port}, MAP ${OUTSIDE_HOST} 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
  ];
}

/** fakeLaunchArgs plus the real extension's license host mapped to the fake (TEST LAUNCH ONLY). */
export function fakeLaunchArgsWithLicense(fake: FakeFacebook): string[] {
  const port = fake.port;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('fakeLaunchArgsWithLicense: not a port');
  return [
    '--no-proxy-server',
    `--host-resolver-rules=MAP www.facebook.com 127.0.0.1:${port}, MAP ${OUTSIDE_HOST} 127.0.0.1:${port}, MAP ${LICENSE_HOST} 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
  ];
}

/** fakeLaunchArgsWithLicense plus the fixture dealer site mapped to the fake (TEST LAUNCH ONLY, task store-ui-operator). */
export function fakeLaunchArgsWithStore(fake: FakeFacebook): string[] {
  const port = fake.port;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('fakeLaunchArgsWithStore: not a port');
  return [
    '--no-proxy-server',
    `--host-resolver-rules=MAP www.facebook.com 127.0.0.1:${port}, MAP ${OUTSIDE_HOST} 127.0.0.1:${port}, MAP ${LICENSE_HOST} 127.0.0.1:${port}, MAP ${DEALER_HOST} 127.0.0.1:${port}, MAP ${PICTURE_HOST} 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
  ];
}

/** TEST CONTEXT ONLY: accept the fake's throwaway certificate. Never used by the worker itself. */
export const FAKE_CONTEXT_OPTIONS: BrowserContextOptions = { ignoreHTTPSErrors: true };

export interface FakeFacebookMapping {
  /**
   * Every address the browser asked for, including redirect targets and requests a route then stopped. A redirect hop
   * the worker's hold stopped inside Chrome is not here: Playwright counts it as a failure of the address that redirected.
   */
  readonly requests: string[];
  /** Every address that got a response (from the fake, the CDN route, or anywhere else: anything foreign is a leak). */
  readonly answered: string[];
  /** The browser's error text for each request that failed, by address (the last failure wins). */
  readonly failures: Map<string, string>;
  /** Addresses that got past every page route to the catch-all route here: neither local nor the fake. Aborted. */
  readonly leaks: string[];
}

/** The hosts a test browser may get an answer from: this machine, the fake www.facebook.com and the made-up CDN. */
export function isFakeOrLocal(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'data:' || u.protocol === 'about:') return true;
    if (isLocalHost(u.hostname) || u.hostname === FAKE_CDN_HOST) return true;
    return u.origin === 'https://www.facebook.com';
  } catch {
    return false;
  }
}

/**
 * Records what the browser asked for in this context, answers the made-up CDN host with a 1x1 picture, and aborts and
 * records everything else that reaches the context routes and is not local or the fake. Context routes run after page
 * routes, so the worker's own navigation guard sees every request first.
 */
export async function mapFakeFacebook(context: BrowserContext): Promise<FakeFacebookMapping> {
  const mapping: FakeFacebookMapping = { requests: [], answered: [], failures: new Map(), leaks: [] };
  context.on('request', (request: Request) => {
    mapping.requests.push(request.url());
  });
  context.on('response', (response) => {
    mapping.answered.push(response.url());
  });
  context.on('requestfailed', (request: Request) => {
    mapping.failures.set(request.url(), request.failure()?.errorText ?? 'unknown');
  });
  // Registered first, so it runs last: anything no newer route handled.
  await context.route('**/*', async (route, request) => {
    if (isFakeOrLocal(request.url()) && new URL(request.url()).hostname !== FAKE_CDN_HOST) return route.continue();
    mapping.leaks.push(request.url());
    return route.abort('blockedbyclient');
  });
  await context.route(
    (url) => url.hostname === FAKE_CDN_HOST,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/gif',
        body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
      }),
  );
  return mapping;
}
