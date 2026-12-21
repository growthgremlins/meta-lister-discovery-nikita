import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, type ListingPackage } from '../src/shared/protocol.js';
import {
  checkStoreForm,
  createStoreUiFacebookAdapter,
  DEFAULT_STORE_UI_TIMING,
  fillMissingColors,
  locationLinesForLog,
  locationMatches,
  pressNext,
  pickLocationSuggestion,
  prepareFormForPublish,
  STORE_LOCATION_MISMATCH,
  STORE_LOCATION_NOT_FOUND,
} from '../src/worker/adapters/store_ui_facebook.js';
import { facebookColor } from '../src/shared/vehicle-colors.js';
import { descriptionSha256, PreconditionError } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError } from '../src/worker/extension/bridge.js';
import {
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  FAKE_LOCATION_DEFAULT,
  fakeLaunchArgs,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';

/*
 * cty-2 (owner decision D46): the Store-UI operator types the package's city into the create form's Location field,
 * picks the matching suggestion, and refuses to publish (FAILED_NOT_SENT) on no match or when the field shows another
 * city. LABEL: fake-facebook fixture only; Facebook's real Location field is UNVERIFIED.
 */

const DESCRIPTION = 'The Store writes this text.\nSecond line.';
const pkg = (over: Partial<ListingPackage> = {}): ListingPackage => ({
  listing_id: 'lst_c2',
  vehicle_id: 'veh_c2',
  vehicle_version: 1,
  vin: '1M8GDM9AXKP042788',
  stock_number: 'C2',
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
  ...over,
});

describe('locationMatches: the field or a suggestion against the package city', () => {
  it('ignores letter case, accents, extra spaces and comma spacing', () => {
    expect(locationMatches('Austin, Texas', 'austin, texas')).toBe(true);
    expect(locationMatches('San José, California', 'San Jose, California')).toBe(true);
    expect(locationMatches('  Austin ,Texas ', 'Austin, Texas')).toBe(true);
    expect(locationMatches('Ubicación', 'ubicacion')).toBe(true);
  });
  it('lets a city without a region match the text before the first comma', () => {
    expect(locationMatches('Austin, Texas', 'Austin')).toBe(true);
    expect(locationMatches('Austin', 'Austin, Texas')).toBe(false);
  });
  it('refuses another city, a longer name and empty text', () => {
    expect(locationMatches('Dallas, Texas', 'Austin, Texas')).toBe(false);
    expect(locationMatches('Austin, Minnesota', 'Austin, Texas')).toBe(false);
    expect(locationMatches('Austinville, Virginia', 'Austin')).toBe(false);
    expect(locationMatches('', 'Austin')).toBe(false);
    expect(locationMatches('Austin', ' ')).toBe(false);
  });
});

describe('pickLocationSuggestion: the one suggestion whose first line is the city', () => {
  it('prefers the one exact match over region matches', () => {
    expect(pickLocationSuggestion(['Austin, Minnesota', 'Austin, Texas'], 'austin, texas')).toBe(1);
    expect(pickLocationSuggestion(['Austin', 'Austin, Texas'], 'Austin')).toBe(0);
  });
  it('takes a region match only when exactly one suggestion has it', () => {
    expect(pickLocationSuggestion(['Dallas, Texas', 'Austin, Texas'], 'Austin')).toBe(1);
    expect(pickLocationSuggestion(['Austin, Texas', 'Austin, Minnesota'], 'Austin')).toBeUndefined();
  });
  it('answers nothing for no match and for two identical exact matches', () => {
    expect(pickLocationSuggestion([], 'Austin')).toBeUndefined();
    expect(pickLocationSuggestion(['Dallas, Texas'], 'Austin, Texas')).toBeUndefined();
    expect(pickLocationSuggestion(['Austin, Texas', 'austin, texas'], 'Austin, Texas')).toBeUndefined();
  });
});

describe('#374 facebookColor: a dealer color name as one of the colors Facebook offers', () => {
  it('knows the Toyota names checked against the dealership photos (2026-12-09)', () => {
    const ext = { 'Ice Cap': 'White', Underground: 'Gray', 'Heavy Metal': 'Gray', 'Storm Cloud': 'Gray', 'Meteor Shower': 'Gray', Overcast: 'Gray', 'Dark Cosmos': 'Blue', 'Ocean Gem': 'Blue' };
    for (const [name, color] of Object.entries(ext)) expect([name, facebookColor('Toyota', 'exterior', name)]).toEqual([name, color]);
    const int = { Boulder: 'Gray', 'Boulder SofTex/fabric mixed media trim': 'Gray', 'Boulder Leather-trimmed': 'Gray', Ash: 'Gray', 'Portobello leather and Ultrasuede\u00ae trim': 'Brown', 'Macadamia leather trim': 'Beige', Nutmeg: 'Tan' };
    for (const [name, color] of Object.entries(int)) expect([name, facebookColor('Toyota', 'interior', name)]).toEqual([name, color]);
  });
  it('takes a name that holds exactly one plain color word, for any make', () => {
    expect(facebookColor('Toyota', 'exterior', 'Celestite')).toBe('Gray');
    expect(facebookColor('Nissan', 'exterior', 'Gun')).toBe('Gray');
    expect(facebookColor('Nissan', 'interior', 'Almond')).toBe('Beige');
    // Cut short by the website: Toyota has an Electric blue and an Electric lime, so nothing is guessed.
    expect(facebookColor('Toyota', 'exterior', 'Electric')).toBeUndefined();
    expect(facebookColor('Honda', 'exterior', 'Platinum White Pearl')).toBe('White');
    expect(facebookColor('Honda', 'exterior', 'Lunar grey metallic')).toBe('Gray');
    expect(facebookColor('Honda', 'interior', 'Black/Red')).toBeUndefined();
  });
  it('guesses nothing: another make, another part of the car, a longer word or no name', () => {
    expect(facebookColor('Honda', 'exterior', 'Storm Cloud')).toBeUndefined();
    expect(facebookColor('Toyota', 'interior', 'Underground')).toBeUndefined();
    expect(facebookColor('Toyota', 'interior', 'Ashen')).toBeUndefined();
    expect(facebookColor('Toyota', 'exterior', 'Pearl')).toBeUndefined();
    expect(facebookColor('Toyota', 'exterior', '  ')).toBeUndefined();
    expect(facebookColor('Toyota', 'exterior', undefined)).toBeUndefined();
  });
});

describe('preflightCreate: a location must be a city label', () => {
  const a = createStoreUiFacebookAdapter({ pilotAccountId: 'acc_pilot', extensionId: 'hjioofifbjbeieneiaebbfglmjfahlio', dealerOrigins: ['https://www.fixture-dealer.test'] });
  const code = (p: ListingPackage) => {
    try {
      a.preflightCreate!(p);
      return 'OK';
    } catch (err) {
      expect(err).toBeInstanceOf(PreconditionError);
      return (err as Error).message;
    }
  };
  it('accepts a package with or without a city and refuses an empty, overlong or non-text one', () => {
    expect(code(pkg())).toBe('OK');
    expect(code(pkg({ location: 'Austin, Texas' }))).toBe('OK');
    expect(code(pkg({ location: '  ' }))).toBe('STORE_LOCATION_INVALID');
    expect(code(pkg({ location: 'x'.repeat(81) }))).toBe('STORE_LOCATION_INVALID');
    expect(code(pkg({ location: 7 as unknown as string }))).toBe('STORE_LOCATION_INVALID');
  });
  it('keeps the default timing for the Location step', () => {
    expect(DEFAULT_STORE_UI_TIMING.locationMs).toBeGreaterThan(0);
  });
});

describe('the Location step on the fake create page (worker against the fake)', () => {
  let fake: FakeFacebook | undefined;
  let context: BrowserContext | undefined;
  let page: Page;
  let root = '';

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-cty2-'));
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
  beforeEach(async () => {
    fake!.market.publishes.length = 0;
    fake!.market.publishLocations.length = 0;
    fake!.market.locationMode = 'normal';
  });
  afterEach(() => {
    fake!.market.locationMode = 'normal';
  });

  /** Opens the create page and fills it the way the Store does (Year, Make, Model, Mileage, Price, Description; never Location). */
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
  const typedInLocation = () => page.evaluate(() => (window as unknown as { __locationInputs?: number }).__locationInputs ?? 0);
  function deps(sub: string) {
    const lines: string[] = [];
    const dir = path.join(root, sub, 'evidence');
    return { lines, dir, d: { evidenceDir: dir, logger: createLogger({}, (l) => lines.push(l)), screenshotMs: 5_000, locationMs: 3_000, pollMs: 50 } };
  }
  /** What the operator does after the pre-publish check: Next, then Publish (the fake's create flow). */
  async function publish(): Promise<void> {
    await page.locator('[role="button"][aria-label="Next"]').click();
    await page.locator('[role="button"][aria-label="Publish"]').click();
    await vi.waitFor(
      () => {
        if (fake!.market.publishes.length === 0) throw new Error('no publish yet');
      },
      { timeout: 10_000, interval: 50 },
    );
  }
  async function refused(p: Promise<unknown>): Promise<ActionDefiniteFailureError> {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ActionDefiniteFailureError);
    return err as ActionDefiniteFailureError;
  }

  it('types the city, picks the matching suggestion (accents and case ignored), passes the check, then publishes with that city', async () => {
    await openFilledForm();
    expect(await locationValue()).toBe(FAKE_LOCATION_DEFAULT);
    const { d, dir, lines } = deps('picked');
    await prepareFormForPublish(page, pkg({ location: 'san jose, california' }), d);
    expect(await locationValue()).toBe('San José, California');
    expect(existsSync(dir)).toBe(false);
    expect(lines).toEqual([]);
    await publish();
    expect(fake!.market.publishes).toEqual(['2021 Honda Accord EX']);
    expect(fake!.market.publishLocations).toEqual(['San José, California']);
  });

  it('picks the suggestion when the real form draws each one as an option inside an option (seen live 2026-12-04)', async () => {
    fake!.market.locationMode = 'nested';
    await openFilledForm();
    const { d, dir, lines } = deps('nested');
    await prepareFormForPublish(page, pkg({ location: 'San Jose, California' }), d);
    expect(await locationValue()).toBe('San José, California');
    expect(existsSync(dir)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('picks the one exact suggestion when a city name exists in two regions', async () => {
    await openFilledForm();
    await prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), deps('exact').d);
    expect(await locationValue()).toBe('Austin, Texas');
  });

  it('stops before Publish with STORE_LOCATION_NOT_FOUND when no suggestion matches', async () => {
    await openFilledForm();
    const err = await refused(prepareFormForPublish(page, pkg({ location: 'Tulsa, Oklahoma' }), deps('nomatch').d));
    expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
    expect(createStoreUiFacebookAdapter({ pilotAccountId: 'a', extensionId: 'hjioofifbjbeieneiaebbfglmjfahlio', dealerOrigins: ['https://www.fixture-dealer.test'] }).definiteFailureBeforeEffectIsNotSent).toBe(true);
    await page.waitForTimeout(500);
    expect(fake!.market.publishes).toEqual([]);
  });

  it('#374: a Location field that never takes the click is STORE_LOCATION_NOT_FOUND (so the AI fallback may try), not a bare timeout', async () => {
    fake!.market.locationMode = 'covered';
    await openFilledForm();
    const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), deps('covered').d));
    expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
    expect(await locationValue()).toBe(FAKE_LOCATION_DEFAULT);
    expect(fake!.market.publishes).toEqual([]);
  });

  it('#374: a suggestion list redrawn under the click is read again and the city is picked (live 2026-12-09 23:02Z)', async () => {
    fake!.market.locationMode = 'redraw';
    await openFilledForm();
    await prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), deps('redraw').d);
    expect(await page.evaluate(() => (window as unknown as { __locationRedrawn?: number }).__locationRedrawn)).toBe(1);
    expect(await locationValue()).toBe('Austin, Texas');
  });

  describe('#413: a form that offers nothing for the full city, only for the town (live 2026-12-10 13:02Z)', () => {
    beforeEach(() => {
      fake!.market.locationMode = 'town-only';
    });

    it('types the town alone and picks the city in the right state, without the AI fallback', async () => {
      await openFilledForm();
      const { d, dir, lines } = deps('town');
      await prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), d);
      expect(await locationValue()).toBe('Austin, Texas');
      expect(existsSync(dir)).toBe(false);
      expect(lines.join('\n')).toContain('store form: location found by the town');
      await publish();
      expect(fake!.market.publishLocations).toEqual(['Austin, Texas']);
    });

    it('picks Fairview, Texas out of the list the live form offered', async () => {
      await openFilledForm();
      await prepareFormForPublish(page, pkg({ location: 'Fairview, Texas' }), deps('live').d);
      expect(await locationValue()).toBe('Fairview, Texas');
    });

    it('never picks the same town in another state', async () => {
      await openFilledForm();
      const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin, Ohio' }), deps('otherstate').d));
      expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
      expect(await locationValue()).toBe('Austin');
      expect(fake!.market.publishes).toEqual([]);
    });
  });

  describe('#423: the log says why a try at the pick ended without a click (live 2026-12-10 18:53Z: no pick, no reason logged)', () => {
    /** The 'store form: location pick ended' lines, without the time and the level. */
    const pickEnds = (lines: string[]) =>
      lines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.msg === 'store form: location pick ended')
        .map(({ ts: _ts, level: _level, msg: _msg, ...fields }) => fields);
    /** A shorter wait than the other cases: every try here runs to its end. */
    const short = (sub: string) => {
      const { d, lines } = deps(sub);
      return { lines, d: { ...d, locationMs: 1_000 } };
    };

    it('no options read: the suggestions are not inside a listbox', async () => {
      fake!.market.locationMode = 'bare-options';
      await openFilledForm();
      const { d, lines } = short('end-no-options');
      const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), d));
      expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
      expect(await page.locator('[data-fake-location-list] [role=option]').count()).toBe(2);
      expect(pickEnds(lines)).toEqual([
        { city: 'Austin, Texas', typed: 'Austin, Texas', reason: 'no-options', options: 0, firstLines: [] },
        { city: 'Austin, Texas', typed: 'Austin', reason: 'no-options', options: 0, firstLines: [] },
      ]);
    });

    it('no match: the list holds the town in other states only', async () => {
      await openFilledForm();
      const { d, lines } = short('end-no-match');
      const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin, Ohio' }), d));
      expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
      expect(pickEnds(lines)).toEqual([
        { city: 'Austin, Ohio', typed: 'Austin, Ohio', reason: 'no-options', options: 0, firstLines: [] },
        { city: 'Austin, Ohio', typed: 'Austin', reason: 'no-match', options: 2, firstLines: ['Austin, Texas', 'Austin, Minnesota'] },
      ]);
    });

    it('two matches: a city without a state that two suggestions fit', async () => {
      await openFilledForm();
      const { d, lines } = short('end-two-matches');
      const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin' }), d));
      expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
      expect(pickEnds(lines)).toEqual([{ city: 'Austin', typed: 'Austin', reason: 'two-matches', options: 2, firstLines: ['Austin, Texas', 'Austin, Minnesota'] }]);
    });

    it('the click failed: the suggestion never takes the click, and the line names the timeout', async () => {
      fake!.market.locationMode = 'option-covered';
      await openFilledForm();
      const { d, lines } = short('end-click-failed');
      const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), d));
      expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
      expect(await page.locator('[role=listbox] [role=option]').count()).toBe(1);
      expect(pickEnds(lines)).toEqual([{ city: 'Austin, Texas', typed: 'Austin, Texas', reason: 'click-failed', error: 'TimeoutError', options: 1, firstLines: ['Austin, Texas'] }]);
    });

    it('the list came after the wait: the line says so and how late, and nothing is picked', async () => {
      fake!.market.locationMode = 'late';
      await openFilledForm();
      const { d, lines } = short('end-late-list');
      const err = await refused(prepareFormForPublish(page, pkg({ location: 'Dallas, Texas' }), d));
      expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
      expect(await locationValue()).toBe('Dallas');
      const ends = pickEnds(lines);
      expect(ends).toEqual([
        { city: 'Dallas, Texas', typed: 'Dallas, Texas', reason: 'no-options', options: 0, firstLines: [] },
        { city: 'Dallas, Texas', typed: 'Dallas', reason: 'late-list', afterMs: expect.any(Number), options: 1, firstLines: ['Dallas, Texas'] },
      ]);
      expect(ends[1]?.afterMs).toBeGreaterThan(0);
      expect(ends[1]?.afterMs).toBeLessThanOrEqual(1_100);
    });

    it('writes first lines only, never the second line of a suggestion', async () => {
      fake!.market.locationMode = 'town-only';
      await openFilledForm();
      const { d, lines } = short('end-first-lines');
      await refused(prepareFormForPublish(page, pkg({ location: 'Fairview, Ohio' }), d));
      expect(pickEnds(lines)[1]).toEqual({
        city: 'Fairview, Ohio',
        typed: 'Fairview',
        reason: 'no-match',
        options: 5,
        firstLines: ['Fairview', 'Fairview, Texas', 'Fairview, KY', 'Downtown Fairview', 'Fairview, PA'],
      });
      expect(lines.join('\n')).not.toContain('checked in');
    });

    it('caps what it writes: at most 8 lines of at most 60 characters', () => {
      const many = Array.from({ length: 12 }, (_, i) => `Town ${i}, ${'x'.repeat(100)}`);
      const capped = locationLinesForLog(many);
      expect(capped).toHaveLength(8);
      expect(capped[0]).toBe(many[0]!.slice(0, 60));
      expect(capped.every((l) => l.length <= 60)).toBe(true);
    });

    it('writes no such line when the pick is made, also after a redrawn list', async () => {
      fake!.market.locationMode = 'redraw';
      await openFilledForm();
      const { d, lines } = deps('end-none');
      await prepareFormForPublish(page, pkg({ location: 'Austin, Texas' }), d);
      expect(await locationValue()).toBe('Austin, Texas');
      expect(pickEnds(lines)).toEqual([]);
    });
  });

  it('stops before Publish with STORE_LOCATION_NOT_FOUND when a city without region is ambiguous', async () => {
    await openFilledForm();
    const err = await refused(prepareFormForPublish(page, pkg({ location: 'Austin' }), deps('ambiguous').d));
    expect(err.reason).toBe(STORE_LOCATION_NOT_FOUND);
    expect(fake!.market.publishes).toEqual([]);
  });

  it('stops before Publish with STORE_LOCATION_MISMATCH when the field shows another city after the pick, with evidence', async () => {
    fake!.market.locationMode = 'wrong-pick';
    await openFilledForm();
    const { d, dir, lines } = deps('mismatch');
    const err = await refused(prepareFormForPublish(page, pkg({ location: 'Dallas, Texas' }), d));
    expect(err.reason).toBe(STORE_LOCATION_MISMATCH);
    expect(await locationValue()).not.toBe('Dallas, Texas');
    await page.waitForTimeout(500);
    expect(fake!.market.publishes).toEqual([]);
    const [name] = readdirSync(dir).filter((n) => n.startsWith('form-mismatch-'));
    expect(err.detail).toBe(name);
    const report = JSON.parse(readFileSync(path.join(dir, name!, 'report.json'), 'utf8')) as { refusal: string; fields: unknown[] };
    expect(report.refusal).toBe(STORE_LOCATION_MISMATCH);
    expect(report.fields).toEqual([{ field: 'Location', problem: 'mismatch', labels_found: 1, expected: 'Dallas, Texas', read: [FAKE_LOCATION_DEFAULT] }]);
    expect(lines).toHaveLength(1);
  });

  it('refuses STORE_LOCATION_MISMATCH at the check when the field was changed after the Location step', async () => {
    await openFilledForm();
    await page.locator('label:has(span:text-is("Location")) input').fill('Springfield, Missouri');
    const err = await refused(checkStoreForm(page, pkg({ location: 'Austin, Texas' }), deps('changed').d));
    expect(err.reason).toBe(STORE_LOCATION_MISMATCH);
    expect(fake!.market.publishes).toEqual([]);
  });

  describe('#374: the two color dropdowns Facebook requires before Next (live 2026-12-09)', () => {
    beforeEach(() => {
      fake!.market.colorMode = 'required';
    });
    afterEach(() => {
      fake!.market.colorMode = 'none';
    });
    const shown = (label: string) => page.locator(`label[role=combobox]:has(span:text-is("${label}")) [data-fake-value]`).textContent();
    const nextDisabled = () => page.locator('[role="button"][aria-label="Next"]').getAttribute('aria-disabled');
    const car = (exterior: string | undefined, interior: string | undefined, make = 'Toyota') => ({ make, exterior, interior });

    it('fills both from the dealer names the Store could not translate; Next opens and the listing publishes', async () => {
      await openFilledForm();
      expect(await nextDisabled()).toBe('true');
      const { d, lines } = deps('colors');
      expect(await fillMissingColors(page, car('Dark Cosmos', 'Boulder SofTex/fabric mixed media trim'), d)).toEqual([]);
      expect([await shown('Exterior color'), await shown('Interior color')]).toEqual(['Blue', 'Gray']);
      expect(await nextDisabled()).toBeNull();
      expect(lines.filter((l) => l.includes('store form: color set'))).toHaveLength(2);
      await prepareFormForPublish(page, pkg(), d);
      await publish();
      expect(fake!.market.publishes).toEqual(['2021 Honda Accord EX']);
    });

    it('never changes a color the Store already filled', async () => {
      await openFilledForm();
      await page.locator('label[role=combobox]:has(span:text-is("Exterior color"))').click();
      await page.locator('[role=listbox] [role=option]:text-is("Black")').click();
      expect(await fillMissingColors(page, car('Ice Cap', 'Boulder'), deps('kept').d)).toEqual([]);
      expect([await shown('Exterior color'), await shown('Interior color')]).toEqual(['Black', 'Gray']);
    });

    it('leaves a color it does not know empty, names the field, and guesses nothing', async () => {
      await openFilledForm();
      const { d, lines } = deps('unknown');
      expect(await fillMissingColors(page, car('Frobnicate Dream', undefined), d)).toEqual(['Exterior color', 'Interior color']);
      expect([await shown('Exterior color'), await shown('Interior color')]).toEqual(['', '']);
      expect(await nextDisabled()).toBe('true');
      expect(lines.filter((l) => l.includes('store form: color not known'))).toHaveLength(2);
      const err = await refused(pressNext(page, ['Exterior color', 'Interior color'], { uiMs: 300, pollMs: 50 }));
      expect(err.reason).toBe('STORE_COLOR_NOT_KNOWN:Exterior color,Interior color');
      expect(fake!.market.publishes).toEqual([]);
    });

    it('does nothing on a form without the two dropdowns', async () => {
      fake!.market.colorMode = 'none';
      await openFilledForm();
      expect(await fillMissingColors(page, car('Frobnicate Dream', undefined), deps('noform').d)).toEqual([]);
    });

    it('a form that lets Next through without a color goes on to Publish', async () => {
      fake!.market.colorMode = 'none';
      await openFilledForm();
      await pressNext(page, ['Interior color'], { uiMs: 3_000, pollMs: 50 });
      expect(await page.locator('[role="button"][aria-label="Publish"]').isVisible()).toBe(true);
    });
  });

  it('leaves the Location field untouched without a city in the package, and publishes as before', async () => {
    await openFilledForm();
    await prepareFormForPublish(page, pkg(), deps('none').d);
    expect(await locationValue()).toBe(FAKE_LOCATION_DEFAULT);
    expect(await typedInLocation()).toBe(0);
    await publish();
    expect(fake!.market.publishes).toEqual(['2021 Honda Accord EX']);
    expect(fake!.market.publishLocations).toEqual([FAKE_LOCATION_DEFAULT]);
  });
});
