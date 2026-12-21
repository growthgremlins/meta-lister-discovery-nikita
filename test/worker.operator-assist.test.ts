import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/shared/log.js';
import type { AssistAction, AssistElement, AssistRequest } from '../src/shared/operator-assist.js';
import { FACEBOOK_BASE_URL, type ListingPackage } from '../src/shared/protocol.js';
import { assistActionProblem, sameTown, setOperatorAssist, townOf } from '../src/worker/adapters/operator_assist.js';
import { prepareFormForPublish, STORE_LOCATION_MISMATCH, STORE_LOCATION_NOT_FOUND } from '../src/worker/adapters/store_ui_facebook.js';
import { CloudError } from '../src/worker/cloud-client.js';
import { descriptionSha256 } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError } from '../src/worker/extension/bridge.js';
import { FAKE_CONTEXT_OPTIONS, FAKE_FB_USER, fakeLaunchArgs, startFakeFacebook, type FakeFacebook } from './fixtures/facebook-fake/server.js';

/*
 * D60: the operator's AI fallback, box side. The model is a scripted stand-in here; what is proven is that the box
 * carries out only actions its own rules allow, and stops as before on anything else. LABEL: fake-facebook fixture
 * only; Facebook's real Location control is UNVERIFIED.
 */

const el = (over: Partial<AssistElement>): AssistElement => ({ i: 0, tag: 'div', role: '', label: '', text: '', value: '', x: 0, y: 0, w: 10, h: 10, ...over });
const LOCATION = el({ i: 1, tag: 'input', role: 'combobox', label: 'Location', value: 'Springfield, Illinois' });
const CONTROLS: AssistElement[] = [
  el({ i: 0, tag: 'input', label: 'Price', value: '$18,995' }),
  LOCATION,
  el({ i: 2, role: 'option', text: 'Fairview, Texas City' }),
  el({ i: 3, role: 'option', text: 'McKinleyville, California' }),
  el({ i: 4, role: 'button', label: 'Next', text: 'Next' }),
  el({ i: 5, role: 'button', label: 'Publish', text: 'Publish' }),
  el({ i: 6, tag: 'li', text: 'Fairview, TX' }),
  el({ i: 7, tag: 'textarea', label: 'Description', value: 'text' }),
];
const problem = (action: AssistAction, touched?: number) => assistActionProblem(action, CONTROLS, 'Fairview, Texas', touched);

describe('townOf and sameTown', () => {
  it('compare the text before the first comma, without case or accents', () => {
    expect(townOf('San José, California')).toBe('san jose');
    expect(sameTown('Fairview, TX', 'Fairview, Texas')).toBe(true);
    expect(sameTown('McKinleyville, California', 'Fairview, Texas')).toBe(false);
    expect(sameTown('', 'Fairview, Texas')).toBe(false);
  });

  // #415: Facebook offers Fairview, KY and Fairview, PA in the same list as Fairview, Texas (FAKE_LOCATION_LIVE).
  it('#415: with a city that names a state, the shown text must name that state too', () => {
    expect(sameTown('Fairview, KY', 'Fairview, Texas')).toBe(false);
    expect(sameTown('Fairview, Pennsylvania', 'Fairview, TX')).toBe(false);
    expect(sameTown('Fairview, Texas', 'Fairview, Texas')).toBe(true);
    // The texts as the box reads them off the live list: first and second line run together.
    expect(sameTown('Fairview, Texas City', 'Fairview, Texas')).toBe(true);
    expect(sameTown('Fairview, KY Fairview, KY · 3,860 people checked in here', 'Fairview, Texas')).toBe(false);
    expect(sameTown('Fairview, PA Fairview, PA · 635 people checked in here', 'Fairview, Texas')).toBe(false);
    expect(sameTown('Fairview, TX · 812 people checked in here', 'Fairview, Texas')).toBe(true);
    expect(sameTown('Fairview, Texas, United States', 'Fairview, TX')).toBe(true);
  });
  it('#415: TX and Texas are the same state, in either direction and in any case', () => {
    expect(sameTown('Fairview, TX', 'Fairview, Texas')).toBe(true);
    expect(sameTown('Fairview, Texas', 'Fairview, TX')).toBe(true);
    expect(sameTown('Fairview, tx', 'fairview, texas')).toBe(true);
    expect(sameTown('Albany, New York', 'Albany, NY')).toBe(true);
    expect(sameTown('Albany, NY', 'Albany, New York')).toBe(true);
    expect(sameTown('Charleston, West Virginia', 'Charleston, WV')).toBe(true);
    // A state whose name ends in another state's name is not that other state.
    expect(sameTown('Charleston, West Virginia', 'Charleston, Virginia')).toBe(false);
    expect(sameTown('Charleston, VA', 'Charleston, West Virginia')).toBe(false);
    expect(sameTown('Washington, District of Columbia', 'Washington, DC')).toBe(true);
  });
  it('#415: a shown text with no state, or one the box cannot read, is refused for a city that names a state', () => {
    expect(sameTown('fairview', 'Fairview, Texas')).toBe(false);
    expect(sameTown('Fairview', 'Fairview, TX')).toBe(false);
    expect(sameTown('Fairview, Collin County', 'Fairview, Texas')).toBe(false);
    expect(sameTown('Fairview, ', 'Fairview, Texas')).toBe(false);
  });
  it('#415: nothing changes for a city saved without a state: the town alone decides', () => {
    expect(sameTown('Fairview, TX', 'Fairview')).toBe(true);
    expect(sameTown('Fairview, KY', 'Fairview')).toBe(true);
    expect(sameTown('fairview', 'Fairview')).toBe(true);
    expect(sameTown('McKinleyville, California', 'Fairview')).toBe(false);
  });
  it('#415: a region that is no US state is compared by its own words', () => {
    expect(sameTown('Toronto, Ontario', 'Toronto, Ontario')).toBe(true);
    expect(sameTown('Toronto, Ontario City', 'Toronto, Ontario')).toBe(true);
    expect(sameTown('Toronto, Ohio', 'Toronto, Ontario')).toBe(false);
    expect(sameTown('Toronto', 'Toronto, Ontario')).toBe(false);
  });
});

describe('assistActionProblem: what the box refuses, whatever the model says', () => {
  it('allows the Location field and a suggestion that names the town', () => {
    expect(problem({ action: 'click', element: 1 })).toBeNull();
    expect(problem({ action: 'clear', element: 1 })).toBeNull();
    expect(problem({ action: 'type_city', element: 1, part: 'before_comma' })).toBeNull();
    expect(problem({ action: 'click', element: 2 })).toBeNull();
    expect(problem({ action: 'click', element: 6 })).toBeNull();
    expect(problem({ action: 'give_up' })).toBeNull();
  });
  it('refuses Publish, Next, another field, another town and a control that is not in the list', () => {
    expect(problem({ action: 'click', element: 5 })).toMatch(/never touches/);
    expect(problem({ action: 'click', element: 4 })).toMatch(/never touches/);
    expect(problem({ action: 'click', element: 0 })).toMatch(/neither the Location field nor the city/);
    expect(problem({ action: 'type_city', element: 7 })).toMatch(/not the Location field/);
    expect(problem({ action: 'type_city', element: 2 })).toMatch(/takes no text/);
    expect(problem({ action: 'click', element: 3 })).toMatch(/another town/);
    expect(problem({ action: 'click', element: 99 })).toMatch(/no control/);
    expect(problem({ action: 'click' })).toMatch(/no control/);
  });
  it('refuses a key press before the Location field was touched, and allows it after', () => {
    expect(problem({ action: 'press_enter' })).toMatch(/before the Location field/);
    expect(problem({ action: 'press_arrow_down' }, 1)).toBeNull();
  });
  it('accepts done only when the Location control shows the town', () => {
    const shows = [{ ...LOCATION, value: 'Fairview, TX' }, CONTROLS[0]!];
    expect(assistActionProblem({ action: 'done', element: 1 }, shows, 'Fairview, Texas', undefined, false)).toMatch(/before any suggestion was picked/);
    expect(assistActionProblem({ action: 'done', element: 1 }, shows, 'Fairview, Texas', undefined, true)).toBeNull();
    expect(assistActionProblem({ action: 'done', element: 1 }, CONTROLS, 'Fairview, Texas', undefined, true)).toMatch(/does not show the city/);
    expect(assistActionProblem({ action: 'done', element: 0 }, shows, 'Fairview, Texas', undefined, true)).toMatch(/not the Location field/);
  });
  it('#415: refuses a suggestion, a list entry and a done that show the town in another state, or in none', () => {
    const list = [
      LOCATION,
      el({ i: 2, role: 'option', text: 'Fairview, KY Fairview, KY · 3,860 people checked in here' }),
      el({ i: 3, tag: 'li', text: 'Fairview, PA' }),
      el({ i: 4, role: 'option', text: 'Fairview' }),
      el({ i: 5, role: 'option', text: 'Fairview, Texas City' }),
    ];
    const click = (element: number, city: string) => assistActionProblem({ action: 'click', element }, list, city, undefined);
    expect(click(2, 'Fairview, Texas')).toMatch(/another town or state/);
    expect(click(3, 'Fairview, Texas')).toMatch(/neither the Location field nor the city/);
    expect(click(4, 'Fairview, Texas')).toMatch(/another town or state/);
    expect(click(5, 'Fairview, Texas')).toBeNull();
    expect(click(5, 'Fairview, TX')).toBeNull();
    const done = (value: string, city: string) => assistActionProblem({ action: 'done', element: 1 }, [{ ...LOCATION, value }], city, undefined, true);
    expect(done('Fairview, KY', 'Fairview, Texas')).toMatch(/does not show the city/);
    expect(done('Fairview, Pennsylvania', 'Fairview, TX')).toMatch(/does not show the city/);
    expect(done('Fairview', 'Fairview, Texas')).toMatch(/does not show the city/);
    expect(done('Fairview, TX', 'Fairview, Texas')).toBeNull();
    expect(done('Fairview, Texas', 'Fairview, TX')).toBeNull();
    // A city saved without a state: as before, the town alone decides.
    expect(click(2, 'Fairview')).toBeNull();
    expect(done('Fairview, KY', 'Fairview')).toBeNull();
  });
});

const DESCRIPTION = 'The Store writes this text.\nSecond line.';
const pkg = (location: string): ListingPackage => ({
  listing_id: 'lst_d60',
  vehicle_id: 'veh_d60',
  vehicle_version: 1,
  vin: '1M8GDM9AXKP042788',
  stock_number: 'D60',
  year: 2021,
  make: 'Honda',
  model: 'Accord',
  trim: 'EX',
  mileage: 12345,
  price_usd: 18995,
  title: '2021 Honda Accord EX',
  description: 'the dealer text',
  photos: [],
  source_url: 'https://www.fixture-dealer.test/used/x.htm',
  expected_description_sha256: descriptionSha256(DESCRIPTION),
  location,
});

describe('the Location step with the AI fallback (fake Facebook)', () => {
  let fake: FakeFacebook | undefined;
  let context: BrowserContext | undefined;
  let page: Page;
  let root = '';

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-d60-'));
    fake = await startFakeFacebook();
    context = await chromium.launchPersistentContext(path.join(root, 'profile'), { headless: true, args: fakeLaunchArgs(fake), ...FAKE_CONTEXT_OPTIONS });
    const p = context.pages()[0] ?? (await context.newPage());
    const before = fake.logins;
    await p.goto(`${FACEBOOK_BASE_URL}/login/`, { waitUntil: 'domcontentloaded' });
    await p.locator('#email').fill(FAKE_FB_USER.email);
    await p.locator('#pass').fill(FAKE_FB_USER.password);
    await p.locator('#loginbutton').click();
    await vi.waitFor(
      () => {
        if (!(fake!.logins > before)) throw new Error('fake Facebook sign-in not observed');
      },
      { timeout: 30_000, interval: 100 },
    );
    await p.waitForLoadState('domcontentloaded');
    page = p;
  }, 120_000);
  afterAll(async () => {
    await context?.close().catch(() => undefined);
    await fake?.close().catch(() => undefined);
    if (root) rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    fake!.market.publishes.length = 0;
    fake!.market.locationMode = 'normal';
  });
  afterEach(() => setOperatorAssist(null));

  async function openFilledForm(): Promise<void> {
    await page.goto(`${FACEBOOK_BASE_URL}/marketplace/create/vehicle`, { waitUntil: 'domcontentloaded' });
    for (const [label, value] of [
      ['Year', '2021'],
      ['Make', 'Honda'],
    ] as const) {
      await page.locator(`label[role=combobox]:has(span:text-is("${label}"))`).click();
      await page.locator(`[role=listbox] [role=option]:text-is("${value}")`).click();
    }
    for (const [label, value] of [
      ['Model', 'Accord EX'],
      ['Mileage', '12,345'],
      ['Price', '$18,995'],
    ] as const) {
      await page.locator(`label:has(span:text-is("${label}")) input`).fill(value);
    }
    await page.locator('label:has(span:text-is("Description")) textarea').fill(DESCRIPTION);
  }
  const locationValue = () => page.locator('label:has(span:text-is("Location")) input').inputValue();
  function deps(sub: string) {
    const lines: string[] = [];
    const dir = path.join(root, sub, 'evidence');
    return { lines, dir, d: { evidenceDir: dir, logger: createLogger({}, (l) => lines.push(l)), screenshotMs: 5_000, locationMs: 2_000, pollMs: 50, assistAccountId: 'acc_d60' } };
  }
  const refusedWith = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ActionDefiniteFailureError);
    return (err as ActionDefiniteFailureError).reason;
  };
  /** A stand-in model that does what a sensible one would: clear, type the town, pick its suggestion, say done. */
  const sensible = (seen: AssistRequest[]) => async (r: AssistRequest): Promise<AssistAction> => {
    seen.push(r);
    const loc = r.elements.find((e) => /location/i.test(e.label) && e.tag === 'input')!;
    const option = r.elements.find((e) => e.role === 'option' && sameTown(e.text, r.city));
    if (r.history.some((h) => h.action.action === 'click')) return { action: 'done', element: loc.i };
    if (r.history.length === 0) return { action: 'clear', element: loc.i };
    if (option) return { action: 'click', element: option.i };
    return { action: 'type_city', element: loc.i, part: 'before_comma' };
  };

  it('off: a city the list never offers stops the job as before, and nothing is asked', async () => {
    await openFilledForm();
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), deps('off').d))).toBe(STORE_LOCATION_NOT_FOUND);
  });

  it('on: the fallback clears the field, types the town, picks its suggestion, and the pre-publish check passes', async () => {
    const seen: AssistRequest[] = [];
    setOperatorAssist(sensible(seen));
    await openFilledForm();
    const { d, dir, lines } = deps('on');
    await prepareFormForPublish(page, pkg('Dallas, TX'), d);
    expect(await locationValue()).toBe('Dallas, Texas');
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen[0]!.account_id).toBe('acc_d60');
    expect(seen.every((r) => r.screenshot_jpeg_base64.length > 1000 && r.elements.length > 3)).toBe(true);
    // The evidence: one folder with every picture, control list and answer.
    const folder = readdirSync(dir).find((n) => n.startsWith('operator-assist-'))!;
    const files = readdirSync(path.join(dir, folder));
    expect(files).toEqual(expect.arrayContaining(['step-1.jpg', 'step-1-controls.json', 'step-1-answer.json', 'result.json']));
    expect(JSON.parse(readFileSync(path.join(dir, folder, 'result.json'), 'utf8'))).toMatchObject({ ok: true });
    expect(lines.join('\n')).toContain('operator AI fallback finished');
  });

  it('on: an answer that names Next is refused, nothing is clicked, and the job stops as before', async () => {
    let asked = 0;
    setOperatorAssist(async (r) => {
      asked++;
      return { action: 'click', element: r.elements.find((e) => e.label === 'Next')!.i };
    });
    await openFilledForm();
    const { d, dir } = deps('refused');
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), d))).toBe(STORE_LOCATION_NOT_FOUND);
    expect(asked).toBe(1);
    expect(new URL(page.url()).pathname).toBe('/marketplace/create/vehicle');
    expect(await page.locator('[role="button"][aria-label="Publish"]').isVisible()).toBe(false);
    const folder = readdirSync(dir).find((n) => n.startsWith('operator-assist-'))!;
    expect(JSON.parse(readFileSync(path.join(dir, folder, 'step-1-answer.json'), 'utf8')).refused).toMatch(/never touches/);
    expect(existsSync(path.join(dir, folder, 'result.json'))).toBe(true);
  });

  it('on: a model that gives up, or a cloud that fails, stops the job as before', async () => {
    setOperatorAssist(async () => ({ action: 'give_up', reason: 'no such city' }));
    await openFilledForm();
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), deps('gaveup').d))).toBe(STORE_LOCATION_NOT_FOUND);
    setOperatorAssist(async () => {
      throw new Error('cloud refused: 404 ASSIST_OFF');
    });
    await openFilledForm();
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), deps('cloudoff').d))).toBe(STORE_LOCATION_NOT_FOUND);
  });

  it('#413: a model call that failed is asked once more, and the fallback goes on (live 2026-12-10: HTTP 503 on the fourth call)', async () => {
    const seen: AssistRequest[] = [];
    const answer = sensible(seen);
    let calls = 0;
    setOperatorAssist(async (r) => {
      if (++calls === 2) throw new CloudError(502, 'ASSIST_FAILED');
      return answer(r);
    });
    await openFilledForm();
    await prepareFormForPublish(page, pkg('Dallas, TX'), deps('again').d);
    expect(await locationValue()).toBe('Dallas, Texas');
    expect(calls).toBe(seen.length + 1);
  });

  it.each([
    ['a second failure in a row', new CloudError(502, 'ASSIST_FAILED'), 2],
    ['the limit of calls per listing', new CloudError(429, 'ASSIST_LIMIT'), 1],
    ['no listing being created', new CloudError(409, 'ASSIST_NO_JOB'), 1],
  ])('#413: %s ends the fallback as before', async (_, error, asked) => {
    let calls = 0;
    setOperatorAssist(async () => {
      calls++;
      throw error;
    });
    await openFilledForm();
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), deps(`ends-${error.code}`).d))).toBe(STORE_LOCATION_NOT_FOUND);
    expect(calls).toBe(asked);
  });

  it('on: Enter on typed text with no suggestion on screen is not a pick, so done is not believed', async () => {
    // What the real model first did on this form: type the whole city (no suggestion appears), press Enter, say done.
    setOperatorAssist(async (r) => {
      const loc = r.elements.find((e) => /location/i.test(e.label) && e.tag === 'input')!;
      const n = r.history.length;
      if (n === 0) return { action: 'clear', element: loc.i };
      if (n === 1) return { action: 'type_city', element: loc.i, part: 'full' };
      if (n === 2) return { action: 'press_enter' };
      return { action: 'done', element: loc.i };
    });
    await openFilledForm();
    const { d, dir } = deps('enter');
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), d))).toBe(STORE_LOCATION_NOT_FOUND);
    const folder = readdirSync(dir).find((n) => n.startsWith('operator-assist-'))!;
    expect(JSON.parse(readFileSync(path.join(dir, folder, 'result.json'), 'utf8')).why).toMatch(/before any suggestion was picked/);
  });

  it('on: a model that says done while the field shows another town is not believed', async () => {
    setOperatorAssist(async (r) => ({ action: 'done', element: r.elements.find((e) => /location/i.test(e.label))!.i }));
    await openFilledForm();
    expect(await refusedWith(prepareFormForPublish(page, pkg('Tulsa, OK'), deps('lied').d))).toBe(STORE_LOCATION_NOT_FOUND);
  });

  describe('#415: the list the live form offered for Fairview, with the same town in Kentucky and Pennsylvania', () => {
    beforeEach(() => {
      fake!.market.locationMode = 'town-only';
    });

    it('on: the city saved as "Fairview, TX" ends on Fairview, Texas, and the pre-publish check passes', async () => {
      const seen: AssistRequest[] = [];
      setOperatorAssist(sensible(seen));
      await openFilledForm();
      await prepareFormForPublish(page, pkg('Fairview, TX'), deps('tx').d);
      expect(await locationValue()).toBe('Fairview, Texas');
      expect(seen.length).toBeGreaterThanOrEqual(3);
    });

    it('on: a model that picks the town in another state is refused, nothing is clicked, and the job stops as before', async () => {
      setOperatorAssist(async (r) => {
        const loc = r.elements.find((e) => /location/i.test(e.label) && e.tag === 'input')!;
        const kentucky = r.elements.find((e) => e.role === 'option' && e.text.startsWith('Fairview, KY'));
        if (r.history.some((h) => h.action.action === 'click')) return { action: 'done', element: loc.i };
        if (r.history.length === 0) return { action: 'clear', element: loc.i };
        if (kentucky) return { action: 'click', element: kentucky.i };
        return { action: 'type_city', element: loc.i, part: 'before_comma' };
      });
      await openFilledForm();
      const { d, dir } = deps('kentucky');
      expect(await refusedWith(prepareFormForPublish(page, pkg('Fairview, TX'), d))).toBe(STORE_LOCATION_NOT_FOUND);
      expect(await locationValue()).toBe('Fairview');
      const folder = readdirSync(dir).find((n) => n.startsWith('operator-assist-'))!;
      expect(JSON.parse(readFileSync(path.join(dir, folder, 'result.json'), 'utf8')).why).toMatch(/another town or state/);
    });
  });

  it('#415: the pre-publish check refuses a confirmed Location control that shows the town in another state', async () => {
    // The field changes after the box read it for the model's last answer: done is believed on what was read, and the
    // check before Publish reads the same control again.
    const answer = sensible([]);
    setOperatorAssist(async (r) => {
      const action = await answer(r);
      if (action.action === 'done') await page.locator('label:has(span:text-is("Location")) input').evaluate((e) => ((e as HTMLInputElement).value = 'Dallas, Georgia'));
      return action;
    });
    await openFilledForm();
    expect(await refusedWith(prepareFormForPublish(page, pkg('Dallas, TX'), deps('changed').d))).toBe(STORE_LOCATION_MISMATCH);
    expect(await locationValue()).toBe('Dallas, Georgia');
    expect(fake!.market.publishes).toEqual([]);
  });
});
