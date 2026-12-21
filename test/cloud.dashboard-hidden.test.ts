// An element marked `hidden` stays hidden on every page drawn in the dashboard shell (fix-enroll-activation-page-test).
// The redesign (88484bb, dsh-redesign-shell) gave `button` a display rule, which beats the browser's own
// `[hidden]{display:none}`: the staff sign-in page then showed the two extension buttons with the feature off, and the
// Browsers page showed "Give back" to a person who holds no control. The shell styles now hide [hidden] outright.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { EXTENSION_BUTTONS } from '../src/cloud/dashboard/enroll-page.js';
import { renderPage, renderPublicPage, renderSoldShell } from '../src/cloud/dashboard/layout.js';

// Every element and class the shell styles with a display value, each marked hidden.
const HIDDEN_BODY = [
  EXTENSION_BUTTONS('enroll'),
  '<div class="control"><button type="button" data-give-back hidden>Give back</button></div>',
  '<form><input type="email" name="username" value="a@example.test" autocomplete="username" hidden></form>',
  '<button type="submit" hidden>b</button><a class="btn" href="#" hidden>a</a>',
  '<input hidden><select hidden><option>x</option></select><textarea hidden></textarea><label hidden>l</label>',
  '<form class="inline" hidden><button>f</button></form><span class="badge" hidden>b</span>',
  '<span class="pill" hidden>p</span><span class="dot" hidden></span><span class="navcount" hidden>1</span>',
  '<a class="row" href="#" hidden>r</a><div class="next" hidden>n</div><div class="stats" hidden>s</div>',
  '<div class="head" hidden>h</div><p class="callout" hidden>c</p><ol class="steps" hidden><li>s</li></ol>',
  '<div class="ov-grid" hidden>g</div>',
]
  .map((html, i) => `<section data-case="${i}">${html}</section>`)
  .join('\n');

const staff: StaffPrincipal = { kind: 'staff', userId: 'u', tenantId: null, role: 'platform_admin' };

const SHELLS: [string, string][] = [
  ['dashboard page', renderPage({ title: 'Sign-in', staff, csrf: 'c', body: HIDDEN_BODY })],
  ['public page', renderPublicPage({ title: 'Sign in', body: HIDDEN_BODY })],
  ['Sold page', renderSoldShell({ title: 'Sold', body: HIDDEN_BODY })],
];

describe('the dashboard shell keeps hidden elements hidden', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  for (const [name, html] of SHELLS) {
    it(`on the ${name}, at desktop and phone width`, async () => {
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 800 }]) {
        const page = await browser.newPage({ viewport });
        try {
          await page.setContent(html);
          const hidden = page.locator('main [hidden]');
          const count = await hidden.count();
          expect(count).toBe(22); // every hidden element of HIDDEN_BODY
          const shown: string[] = [];
          for (let i = 0; i < count; i++) {
            const el = hidden.nth(i);
            if (await el.isVisible()) shown.push(await el.evaluate((node) => node.outerHTML.slice(0, 80)));
          }
          expect(shown, `${viewport.width}px`).toEqual([]);
          // The feature turned on: the page script sets hidden=false and the buttons do show.
          await page.evaluate(() => document.querySelectorAll('[data-testid=enroll-extension]').forEach((b) => ((b as HTMLElement).hidden = false)));
          expect(await page.locator('[data-testid=enroll-extension]').isVisible()).toBe(true);
        } finally {
          await page.close();
        }
      }
    });
  }
});
