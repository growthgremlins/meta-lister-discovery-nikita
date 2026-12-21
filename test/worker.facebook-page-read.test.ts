// The Store-UI adapter's read-only Facebook page reader (D35): the seller's list and the item page, ported from the
// bridge build's bridgePage.ts. Headless Chromium against routed fixture pages (every request is fulfilled here, nothing
// reaches the network). The fixtures model the facebook-fake pages; every selector stays UNVERIFIED against live Facebook.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
  cardMatches,
  observeItem,
  ownProfilePath,
  readProfileCards,
  readSellingCards,
  SELLING_PATH,
  type SellingCard,
} from '../src/worker/adapters/facebook_page_read.js';
import { FAKE_IDENTITY_HOLD_TEXT, FAKE_PROFILE_PATH, FAKE_RENEW_TIP, profilePage, realSellingPage, type FakeListing } from './fixtures/facebook-fake/server.js';

const FB = 'https://www.facebook.com';
const FAST = { capMs: 1_200, pollMs: 50 };

const html = (body: string) => `<!doctype html><html><head><meta charset=utf-8><title>t</title></head><body>${body}</body></html>`;
const card = (id: string, title: string, price: string) =>
  `<div><a href="/marketplace/item/${id}/"><span dir="auto">${title}</span><span dir="auto">${price}</span></a></div>`;

const SELLING = html(
  `<div role="main">${card('1000000000001', '2021 Honda Accord EX', '$15,000')}${card('999000000000001', '1999 Unrelated Fixture Wagon', '$1,000')}</div>`,
);

let browser: Browser;
let context: BrowserContext;
let page: Page;
let pages: Map<string, string>;
let outside: string[];

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

async function open(path: string, routes: Record<string, string>): Promise<void> {
  await context?.close();
  context = await browser.newContext();
  pages = new Map(Object.entries(routes));
  outside = [];
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== FB) outside.push(u.origin);
    const body = u.origin === FB ? pages.get(u.pathname) : undefined;
    return route.fulfill(body === undefined ? { status: 404, contentType: 'text/html', body: html('<h1>Not found</h1>') } : { status: 200, contentType: 'text/html', body });
  });
  page = await context.newPage();
  await page.goto(`${FB}${path}`);
}

describe('readSellingCards', () => {
  it('reads every card with one price and a title; the card is the highest ancestor holding no other id', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: SELLING });
    expect(await readSellingCards(page, FAST)).toEqual({
      state: 'ok',
      cards: [
        { id: '1000000000001', title: '2021 Honda Accord EX', price: 15000 },
        { id: '999000000000001', title: '1999 Unrelated Fixture Wagon', price: 1000 },
      ],
    });
    expect(outside).toEqual([]);
  });

  it('leaves out a card with no price, two prices or no title, and reads nested lines once', async () => {
    const body = html(
      `<div role="main">` +
        card('1000000000002', '2020 Toyota Camry', 'no price here') +
        `<div><a href="/marketplace/item/1000000000003/"><span dir="auto">2019 Ford Focus</span><span dir="auto">$9,000</span><span dir="auto">$8,000</span></a></div>` +
        `<div><a href="/marketplace/item/1000000000004/"><span dir="auto">$7,500</span></a></div>` +
        `<div><a href="/marketplace/item/1000000000005/"><span dir="auto"><span dir="auto">2018 Mazda 3</span></span><span dir="auto">$6,250</span></a><a href="/marketplace/item/1000000000005/">again</a></div>` +
        `</div>`,
    );
    await open(SELLING_PATH, { [SELLING_PATH]: body });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [{ id: '1000000000005', title: '2018 Mazda 3', price: 6250 }] });
  });

  it('waits for a list that renders late and holds still', async () => {
    const late = html(
      `<div role="main" id="m"></div><script>setTimeout(()=>{document.getElementById('m').innerHTML=${JSON.stringify(card('1000000000006', '2022 Subaru Forester', '$16,767'))}},300)</script>`,
    );
    await open(SELLING_PATH, { [SELLING_PATH]: late });
    expect(await readSellingCards(page, { capMs: 5_000, pollMs: 50 })).toEqual({
      state: 'ok',
      cards: [{ id: '1000000000006', title: '2022 Subaru Forester', price: 16767 }],
    });
  });

  it('an empty list that stays empty for the whole read window is "no listings" (D36)', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: html('<div role="main"><div><span dir="auto">No listings</span></div></div>') });
    const t0 = Date.now();
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(FAST.capMs - FAST.pollMs);
  });

  it('an item link whose card cannot be read is list_not_rendered, never "no listings"', async () => {
    const odd = html('<div role="main"><div><a href="/marketplace/item/1000000000008/"><span dir="auto">2017 Jeep</span></a></div></div>');
    await open(SELLING_PATH, { [SELLING_PATH]: odd });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'unavailable', reason: 'list_not_rendered' });
  });

  it('a card that showed and went away is list_not_rendered, never "no listings"', async () => {
    const vanish = html(
      `<div role="main" id="m"></div><script>var n=0,m=document.getElementById('m'),t=setInterval(()=>{n++;m.innerHTML='<div><a href="/marketplace/item/1000000000007/"><span dir="auto">2020 Kia Soul</span><span dir="auto">$'+(11000+n)+'</span></a></div>'},10);setTimeout(()=>{clearInterval(t);m.innerHTML=''},400)</script>`,
    );
    await open(SELLING_PATH, { [SELLING_PATH]: vanish });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'unavailable', reason: 'list_not_rendered' });
  });

  it('a login or challenge page is reported, never read past', async () => {
    await open('/login/', { '/login/': html('<input type="password">') });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'logged_out' });
    await open('/marketplace/', { '/marketplace/': html('<div role="main">Marketplace</div>') });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'logged_out' });
    await open(SELLING_PATH, { [SELLING_PATH]: html(`<div role="main">${card('1000000000001', '2021 Honda Accord EX', '$15,000')}<input type="password"></div>`) });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'logged_out' });
    await open('/checkpoint/123/', { '/checkpoint/123/': html('<h1>Security check</h1>') });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'challenged' });
    await open('/two_step_verification/two_factor/', { '/two_step_verification/two_factor/': html('<h1>Code</h1>') });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'challenged' });
  });

  it("Facebook's restriction words are reported as restricted", async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: html(`<div role="main"><p>You’re temporarily blocked</p><p>You're temporarily blocked</p>${card('1000000000001', '2021 Honda Accord EX', '$15,000')}</div>`) });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'restricted' });
    await open(SELLING_PATH, { [SELLING_PATH]: html(`<div role="main"><p>Your listing is pending review</p>${card('1000000000001', '2021 Honda Accord EX', '$15,000')}</div>`) });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'restricted' });
  });

  it('another page is wrong_page', async () => {
    await open('/marketplace/inbox/', { '/marketplace/inbox/': SELLING });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'unavailable', reason: 'wrong_page' });
  });

  it('a closed page is unavailable, never thrown with page text', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: SELLING });
    await page.close();
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'unavailable', reason: 'page_error' });
  });
});

// Task str-10: the selling page as seen live on 2026-11-20 has no item link in its main region (realSellingPage).
describe('readSellingCards, the real-shape page (task str-10)', () => {
  const RAV4: FakeListing = { id: '1000000000101', title: '2024 Toyota RAV4 XLE Premium', price: 31995, identityHold: true };
  const ACCORD: FakeListing = { id: '1000000000102', title: '2021 Honda Accord EX', price: 18995, renewTip: true };
  const line = (t: string) => `<div><span dir="auto">${t}</span></div>`;

  it('reads each card without an item link: id null, the title is not a notice, the ad preview is no card', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: realSellingPage([RAV4, ACCORD]) });
    expect(await readSellingCards(page, FAST)).toEqual({
      state: 'ok',
      cards: [
        { id: null, title: '2024 Toyota RAV4 XLE Premium', price: 31995 },
        { id: null, title: '2021 Honda Accord EX', price: 18995 },
      ],
    });
    expect(outside).toEqual([]);
  });

  it('one card: the card climbs to the list, its links and headings are never the title, the preview is no card', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: realSellingPage([ACCORD]) });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [{ id: null, title: '2021 Honda Accord EX', price: 18995 }] });
    await open(SELLING_PATH, { [SELLING_PATH]: realSellingPage([{ ...ACCORD, renewTip: false, identityHold: true }], { adPreview: false }) });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [{ id: null, title: '2021 Honda Accord EX', price: 18995 }] });
  });

  it('a card with no title line before its price takes no notice, tip or link as its title', async () => {
    const body = html(
      `<div role="main"><div><div><a href="/marketplace/create/"><span dir="auto">Create new listing</span></a>${line(FAKE_RENEW_TIP)}${line(FAKE_IDENTITY_HOLD_TEXT)}${line('$9,500')}${line('Active · Listed on 11/19')}</div>` +
        `<div>${line('2019 Ford Focus SE')}${line('$7,000')}${line('Listed on Marketplace')}</div></div></div>`,
    );
    await open(SELLING_PATH, { [SELLING_PATH]: body });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [{ id: null, title: '2019 Ford Focus SE', price: 7000 }] });
  });

  it('an item link whose own card cannot be read (two prices) gives its id to the price-anchored card', async () => {
    const body = html(
      `<div role="main"><div><div><div><a href="/marketplace/item/1000000000103/"><img alt=""></a></div>${line(FAKE_RENEW_TIP)}${line('2022 Subaru Forester')}${line('$16,767')}${line('Listed on 11/18')}</div>` +
        `<div>${line('Boost for')}${line('$5')}</div></div></div>`,
    );
    await open(SELLING_PATH, { [SELLING_PATH]: body });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [{ id: '1000000000103', title: '2022 Subaru Forester', price: 16767 }] });
  });

  it('a price whose card cannot be read is list_not_rendered, never "no listings"', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: html('<div role="main"><div><span dir="auto">2017 Jeep</span><span dir="auto">$4,000</span></div></div>') });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'unavailable', reason: 'list_not_rendered' });
  });

  it('an empty real-shape page stays "no listings" (D36)', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: realSellingPage([]) });
    expect(await readSellingCards(page, FAST)).toEqual({ state: 'ok', cards: [] });
  });
});

describe('ownProfilePath and readProfileCards (task str-10)', () => {
  const ACCORD: FakeListing = { id: '1000000000102', title: '2021 Honda Accord EX', price: 18995 };

  it('the one own profile link of the selling page; none, or two distinct, is null', async () => {
    await open(SELLING_PATH, { [SELLING_PATH]: realSellingPage([ACCORD]) });
    expect(await ownProfilePath(page)).toBe(FAKE_PROFILE_PATH);
    await open(SELLING_PATH, { [SELLING_PATH]: realSellingPage([ACCORD], { profilePath: null }) });
    expect(await ownProfilePath(page)).toBeNull();
    const two = html(
      `<div role="main"><a href="/marketplace/profile/100012345678/?ref=x">a</a><a href="${FB}/marketplace/profile/100012345678/">b</a><a href="/marketplace/profile/200012345678/">c</a></div>`,
    );
    await open(SELLING_PATH, { [SELLING_PATH]: two });
    expect(await ownProfilePath(page)).toBeNull();
    const one = html(`<div role="main"><a href="/marketplace/profile/100012345678/?ref=x">a</a><a href="${FB}/marketplace/profile/100012345678">b</a></div>`);
    await open(SELLING_PATH, { [SELLING_PATH]: one });
    expect(await ownProfilePath(page)).toBe(FAKE_PROFILE_PATH);
    await open('/marketplace/inbox/', { '/marketplace/inbox/': realSellingPage([ACCORD]) });
    expect(await ownProfilePath(page)).toBeNull();
  });

  it('reads the profile item-link cards; another page is wrong_page; an empty profile is no cards', async () => {
    await open(FAKE_PROFILE_PATH, { [FAKE_PROFILE_PATH]: profilePage([ACCORD, { id: '1000000000104', title: '2020 Kia Soul', price: 11000 }]) });
    expect(await readProfileCards(page, FAKE_PROFILE_PATH, FAST)).toEqual({
      state: 'ok',
      links: 2,
      cards: [
        { id: '1000000000102', title: '2021 Honda Accord EX', price: 18995 },
        { id: '1000000000104', title: '2020 Kia Soul', price: 11000 },
      ],
    });
    expect(await readProfileCards(page, '/marketplace/profile/200012345678/', FAST)).toEqual({ state: 'unavailable', reason: 'wrong_page' });
    await open(FAKE_PROFILE_PATH, { [FAKE_PROFILE_PATH]: profilePage([]) });
    expect(await readProfileCards(page, FAKE_PROFILE_PATH, FAST)).toEqual({ state: 'ok', links: 0, cards: [] });
    await open('/checkpoint/1/', { '/checkpoint/1/': html('<h1>Check</h1>') });
    expect(await readProfileCards(page, FAKE_PROFILE_PATH, FAST)).toEqual({ state: 'challenged' });
  });
});

describe('cardMatches', () => {
  const c = (title: string, price = 15000): SellingCard => ({ id: '1000000000001', title, price });
  const q = { year: 2021, make: 'Honda', model: 'Accord', price_usd: 15000 };
  it('needs the price and the year, make and model as whole words, any case', () => {
    expect(cardMatches(c('2021 Honda Accord EX'), q)).toBe(true);
    expect(cardMatches(c('2021 HONDA accord'), q)).toBe(true);
    expect(cardMatches(c('2021 Honda Accord EX', 15001), q)).toBe(false);
    expect(cardMatches(c('2020 Honda Accord EX'), q)).toBe(false);
    expect(cardMatches(c('2021 Honda Accordion'), q)).toBe(false);
    expect(cardMatches(c('12021 Honda Accord'), q)).toBe(false);
    expect(cardMatches(c('2021 Honda'), q)).toBe(false);
  });
  it('a blank make or model never matches; regex characters are literal', () => {
    expect(cardMatches(c('2021 Honda Accord'), { ...q, model: ' ' })).toBe(false);
    expect(cardMatches(c('2021 Honda C.R-V'), { ...q, model: 'C.R-V' })).toBe(true);
    expect(cardMatches(c('2021 Honda CXR-V'), { ...q, model: 'C.R-V' })).toBe(false);
    expect(cardMatches(c('2021 Honda Accord'), { ...q, model: '.*' })).toBe(false);
  });
});

describe('observeItem', () => {
  const id = '1000000000001';
  const itemPath = `/marketplace/item/${id}/`;
  const item = (extra = '') =>
    html(
      `<div role="main"><h1 dir="auto">2021 Honda Accord EX</h1><span dir="auto">$15,000</span><span dir="auto">Driven 31,415 miles</span>` +
        `<span dir="auto">Make</span><span dir="auto">Honda</span><span dir="auto">Model</span><span dir="auto">Accord</span>` +
        `<span dir="auto">Seller's description</span><span dir="auto">Clean. VIN 1HGCV1F30MA000001 Stock A1</span>${extra}</div>`,
    );

  it('reads each field only when unambiguous', async () => {
    await open(itemPath, { [itemPath]: item() });
    expect(await observeItem(page, id, FAST)).toEqual({
      state: 'ok',
      observed: { year: 2021, price_usd: 15000, mileage: 31415, make: 'Honda', model: 'Accord', description: 'Clean. VIN 1HGCV1F30MA000001 Stock A1' },
    });
  });

  it('a "See more" line, a second price or a second label drops that field', async () => {
    await open(itemPath, { [itemPath]: item('<span dir="auto">See more</span><span dir="auto">$14,000</span><span dir="auto">Make</span><span dir="auto">Acura</span>') });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'ok', observed: { year: 2021, mileage: 31415, model: 'Accord' } });
  });

  it('#374: a description Facebook cut short, with "See more" at the end of its text, is not read (live 2026-12-08 and 2026-12-09)', async () => {
    const cut = item().replace('Clean. VIN 1HGCV1F30MA000001 Stock A1', 'Clean. Message me for a time. <div role="button" style="display:inline">See more</div>');
    await open(itemPath, { [itemPath]: cut });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'ok', observed: { year: 2021, price_usd: 15000, mileage: 31415, make: 'Honda', model: 'Accord' } });
  });

  it('a gone listing is not_found', async () => {
    await open(itemPath, { [itemPath]: html('<div role="main"><span>This listing is no longer available</span></div>') });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'not_found' });
  });

  it('another item, another page or an unrendered item fails closed', async () => {
    await open('/marketplace/item/1000000000009/', { '/marketplace/item/1000000000009/': item() });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'unavailable', reason: 'wrong_page' });
    await open(SELLING_PATH, { [SELLING_PATH]: SELLING });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'unavailable', reason: 'wrong_page' });
    await open(itemPath, { [itemPath]: html('<div role="main"><span dir="auto">Loading</span></div>') });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'unavailable', reason: 'item_not_rendered' });
    expect(await observeItem(page, 'not-digits', FAST)).toEqual({ state: 'unavailable', reason: 'wrong_page' });
  });

  it('login, challenge and restriction pages are reported', async () => {
    await open(itemPath, { [itemPath]: html('<div role="main"><h1>Log in</h1><input type="password"></div>') });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'logged_out' });
    await open('/checkpoint/1/', { '/checkpoint/1/': html('<h1>Check</h1>') });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'challenged' });
    await open(itemPath, { [itemPath]: item('<span dir="auto">Your account is restricted</span>') });
    expect(await observeItem(page, id, FAST)).toEqual({ state: 'restricted' });
  });
});
