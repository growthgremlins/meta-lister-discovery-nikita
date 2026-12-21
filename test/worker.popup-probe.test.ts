import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probePopup } from '../src/worker/popup-probe.js';

/*
 * The pop-up probe on a real Chromium against a MADE-UP page (answered in place of www.facebook.com by a route; nothing goes to the network). The
 * page only has what is known of the real one (a header button labelled "Messenger", a dialog labelled "Messenger" with
 * a grid and a tab list); the rest is invented to check that the record carries structure and never a name or a
 * message. What the real panel holds is exactly what the probe is for.
 */

const page = (opts: { buttons?: number; password?: boolean; rail?: boolean; badge?: boolean } = {}) => `<!doctype html><title>(2) Facebook</title>
<div role="banner">${'<div role="button" aria-label="Messenger, 2 unread" aria-expanded="false" style="width:40px;height:40px" onclick="toggle()"><a aria-label="Messenger, 2 unread" aria-expanded="false" style="display:block;width:40px;height:40px">m</a></div>'.repeat(opts.buttons ?? 1)}</div>
${opts.rail ? '<div role="navigation"><a aria-label="Messenger, 2 unread" aria-expanded="false" href="/messages/" style="display:block;width:40px;height:40px">m</a></div>' : ''}
${opts.badge ? '<div role="button" aria-label="Messenger, 2 unread" aria-expanded="false" style="position:fixed;left:26px;top:2px;width:19px;height:19px;background:red" onclick="toggle()">2</div>' : ''}
<div role="main" style="height:300px">${opts.password ? '<input type="password">' : ''}feed</div>
<div id="slot"></div>
<script>
  var open = false;
  function folder() {
    document.querySelector('[role="grid"]').innerHTML = '<div role="row"><div role="gridcell"><a href="/messages/t/999999999/"><span dir="auto">SECRET BUYER · 2019 Secret Truck</span><span dir="auto">SECRET WORDS</span></a></div></div>';
  }
  function toggle() {
    open = !open;
    document.querySelectorAll('[aria-label^="Messenger"][aria-expanded]').forEach(function (b) { b.setAttribute('aria-expanded', String(open)); });
    document.getElementById('slot').innerHTML = !open ? '' :
      '<div role="dialog" aria-label="Messenger" style="position:fixed;top:50px;right:0;width:360px;height:400px;background:#fff">' +
      '<div role="button" aria-label="See all in Messenger">x</div><a aria-label="New message" href="/messages/new/">n</a>' +
      '<div role="tablist"><div role="tab" aria-selected="true">All</div><div role="tab" aria-selected="false">Unread</div></div>' +
      '<div role="grid">' +
      '<div role="row"><div role="gridcell"><a href="/messages/t/1234567890/"><span dir="auto">SECRET BUYER · 2019 Secret Truck</span><span dir="auto">SECRET WORDS</span></a><div role="button" aria-label="Mark as unread for SECRET BUYER" aria-haspopup="menu">o</div></div></div>' +
      '<div role="row"><div role="gridcell"><div role="button" onclick="folder()"><span dir="auto">Marketplace</span><span dir="auto">3 new messages</span></div></div></div>' +
      '</div></div>';
  }
</script>`;

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

async function run(v: Parameters<typeof page>[0] = {}, origin = 'https://www.facebook.com') {
  const p = await browser.newPage();
  try {
    // Nothing goes to the network: every request is answered here with the made-up page.
    await p.route('**/*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: page(v) }));
    await p.goto(`${origin}/`);
    const record = await probePopup(p, { waitMs: 3_000, pollMs: 100 });
    const stillOpen = await p.locator('[role="dialog"]').count();
    return { record, stillOpen };
  } finally {
    await p.close();
  }
}

describe('the pop-up probe', () => {
  it('opens the panel with one click, records its structure and closes it again; no name and no message leaves the page', async () => {
    const { record, stillOpen } = await run();
    expect(record.ok).toBe(true);
    expect(record.closed).toBe(true);
    expect(stillOpen).toBe(0);
    expect(record.buttons).toEqual([{ label: 'Messenger, 2 unread', expanded: 'false' }]);
    expect(record.panel).toMatchObject({ shown: true, grids: 1, tablists: 1, rows: 2, thread_links: 1 });
    expect(record.panel!['tabs']).toEqual([{ label: 'All', selected: true }, { label: 'Unread', selected: false }]);
    expect(record.panel!['controls']).toEqual([
      { label: 'See all in Messenger', tag: 'div', href_shape: null },
      { label: 'New message', tag: 'a', href_shape: '/messages/new/' },
    ]);
    expect(record.panel!['row_shapes']).toMatchObject([
      { lines: 2, first_has_separator: true, first_is_marketplace: false, link_shapes: ['/messages/t/##########/'], menus: 1, unread_label: true },
      { lines: 2, first_has_separator: false, first_is_marketplace: true, link_shapes: [] },
    ]);
    const text = JSON.stringify(record);
    expect(text).not.toContain('SECRET');
    expect(text).not.toMatch(/\d{5}/);
  }, 60_000);

  it('step 2: one click on the Marketplace row, and the record of what the panel then holds', async () => {
    const p = await browser.newPage();
    try {
      await p.route('**/*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: page() }));
      await p.goto('https://www.facebook.com/');
      const record = await probePopup(p, { waitMs: 3_000, pollMs: 100, marketplace: true });
      expect(record).toMatchObject({ ok: true, closed: true, folder: { clicked: true, path_shape: '/' } });
      expect(record.folder!.panel).toMatchObject({ rows: 1, thread_links: 1 });
      expect(record.folder!.panel!['row_shapes']).toMatchObject([{ first_has_separator: true, link_shapes: ['/messages/t/#########/'] }]);
      expect(JSON.stringify(record)).not.toContain('SECRET');
    } finally {
      await p.close();
    }
  }, 60_000);

  it('with a second such link outside the banner, uses the button in the banner', async () => {
    const { record, stillOpen } = await run({ rail: true });
    expect(record).toMatchObject({ ok: true, closed: true });
    expect(stillOpen).toBe(0);
    expect(record.candidates).toHaveLength(2);
  }, 60_000);

  it('with a count badge on the corner of the icon that carries the same label, uses the icon', async () => {
    const { record, stillOpen } = await run({ badge: true });
    expect(record).toMatchObject({ ok: true, closed: true });
    expect(stillOpen).toBe(0);
    expect(record.candidates).toHaveLength(2);
  }, 60_000);

  it('touches nothing on a page that is not Facebook, has a password field, or shows more than one such button', async () => {
    expect((await run({}, 'https://example.test')).record).toMatchObject({ ok: false, reason: 'not_facebook' });
    const withPassword = await run({ password: true });
    expect(withPassword.record).toMatchObject({ ok: false, reason: 'blocked_page' });
    expect(withPassword.stillOpen).toBe(0);
    const two = await run({ buttons: 2 });
    expect(two.record).toMatchObject({ ok: false, reason: 'button_ambiguous' });
    expect(two.stillOpen).toBe(0);
  }, 60_000);
});
