import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../src/shared/log.js';
import { BG_PHOTO_INDEXES_MAX, BG_SCENE_ID, DESCRIPTION_CHECK_UNATTENDED, FACEBOOK_BASE_URL, isBgPhotoIndexes, type AccountTarget, type ListingPackage } from '../src/shared/protocol.js';
import { FACEBOOK_NOT_PILOT_MESSAGE } from '../src/worker/adapters/extension_facebook.js';
import { adapterResolver, effectiveDealerOrigins, NO_DEALER_ORIGIN, parseCloudDealerOrigins, STORE_UI_DEFAULT_DEALER_ORIGINS, type AdapterJob } from '../src/worker/adapters/registry.js';
import { cloudFlagAdapterResolver, dealerOriginsResolver, pilotListAdapterResolver } from '../src/worker/facebook_config.js';
import { WorkerRunner } from '../src/worker/runner.js';
import {
  classifyFillBanner,
  classifyPublishBanner,
  createStoreUiFacebookAdapter,
  DEFAULT_STORE_UI_TIMING,
  expectedBackgroundsSentence,
  pickerEditsState,
  pickerSelectionMatches,
  pickerUnavailable,
  type PickerCell,
  checkStoreForm,
  comboMatches,
  formDiffs,
  formEvidence,
  FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED,
  IDENTITY_HOLD_PHRASE,
  identityHold,
  identifyPublishedListing,
  modelMatches,
  readStoreForm,
  type FormFieldEvidence,
  STORE_UI_UPDATE_NOT_SUPPORTED,
  type FormRead,
  MARKETPLACE_DESCRIPTION_MAX,
  STORE_PLATFORM_PHOTO_HOSTS,
  storeSitePatterns,
  unattendedDescriptionProblem,
} from '../src/worker/adapters/store_ui_facebook.js';
import { AmbiguousListingError, descriptionSha256, listingMatches, PreconditionError, SessionLostError, type AdapterContext, type FoundListing } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError } from '../src/worker/extension/bridge.js';
import {
  FAKE_IDENTITY_HOLD_PATH,
  FAKE_IDENTITY_HOLD_TEXT,
  FAKE_PROFILE_PATH,
  profilePage,
  realSellingPage,
  sellingPage,
  type FakeListing,
} from './fixtures/facebook-fake/server.js';
import { consumeAttemptScope, createAttemptScope, createInspectionScope, createTestScope, type AttemptScope } from '../src/worker/operator/scopes.js';

// D35: the Store-UI operator's pure checks and every failure it must raise before it touches a browser. The browser
// flow itself is proven on the controlled fake (test/e2e.headed-store-ui-probe.test.ts and the headed operator e2e).

const PILOT = 'acc_pilot';
const EXT_ID = 'hjioofifbjbeieneiaebbfglmjfahlio';
const DEALER = 'https://www.fixture-dealer.test';
const DESCRIPTION = 'The Store writes this text.\nSecond line.';
const SHA = descriptionSha256(DESCRIPTION);
const SCREEN = { display: ':7', xauthorityPath: '/tmp/x/auth', width: 1280, height: 800 };

const account = (id = PILOT): AccountTarget => ({ account_id: id, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: 'owner' });
const pkg = (over: Partial<ListingPackage> = {}): ListingPackage => ({
  listing_id: 'lst_s1',
  vehicle_id: 'veh_s1',
  vehicle_version: 1,
  vin: '1M8GDM9AXKP042788',
  stock_number: 'S1',
  year: 2021,
  make: 'Honda',
  model: 'Accord',
  trim: 'EX',
  mileage: 12345,
  price_usd: 18995,
  title: '2021 Honda Accord EX',
  description: 'the dealer text, not what the Store writes',
  photos: [],
  source_url: `${DEALER}/used/x.htm`,
  expected_description_sha256: SHA,
  ...over,
});
const adapter = (over: Partial<Parameters<typeof createStoreUiFacebookAdapter>[0]> = {}) =>
  createStoreUiFacebookAdapter({ pilotAccountId: PILOT, extensionId: EXT_ID, dealerOrigins: [DEALER], ...over });

/** A context whose page must never be used: every test here fails before the operator opens anything. */
function ctx(acc = PILOT, screen?: AdapterContext['screen']): AdapterContext {
  const page = new Proxy({}, { get: (_t, prop) => { throw new Error(`page.${String(prop)} must not be used`); } });
  return { page, account: account(acc), photoBytes: async () => Buffer.alloc(0), ...(screen ? { screen } : {}) } as unknown as AdapterContext;
}
const attempt = () => createAttemptScope('job_s1', 1);

async function definiteFailure(p: Promise<unknown>): Promise<ActionDefiniteFailureError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ActionDefiniteFailureError);
  return err as ActionDefiniteFailureError;
}

describe('modelMatches: the Store writes "model trim" into Model', () => {
  it('accepts the model alone or followed by a trim, in any letter case', () => {
    expect(modelMatches('Accord', 'Accord')).toBe(true);
    expect(modelMatches('Accord EX', 'Accord')).toBe(true);
    expect(modelMatches('  accord ex  ', 'ACCORD')).toBe(true);
  });
  it('refuses a different word that only starts with the model, and an empty model', () => {
    expect(modelMatches('Accordion', 'Accord')).toBe(false);
    expect(modelMatches('Civic', 'Accord')).toBe(false);
    expect(modelMatches('Accord', '')).toBe(false);
    expect(modelMatches('', '  ')).toBe(false);
  });
});

describe("classifyFillBanner: the Store's fill banner, by its text", () => {
  it('is pending while empty, filling or adding', () => {
    expect(classifyFillBanner(null, '')).toEqual({ state: 'pending' });
    expect(classifyFillBanner('   ', 'dreidas-info')).toEqual({ state: 'pending' });
    expect(classifyFillBanner('Filling the form…', '')).toEqual({ state: 'pending' });
    expect(classifyFillBanner('Adding photos…', '')).toEqual({ state: 'pending' });
  });
  it.each([
    ['This vehicle is no longer in the queue.', 'STORE_QUEUE_ROW_MISSING'],
    ['This vehicle has no price yet.', 'STORE_NO_PRICE'],
    ['Market Lister: enter your access key first.', 'STORE_LOCKED'],
    ['Could not fill the form. Try again.', 'STORE_FILL_FAILED'],
    // D59: a colleague warning with no fill facts after it is still not a fill.
    ['Trainer D posted this today. Check before you publish.', 'STORE_FILL_UNRECOGNISED'],
    ['Could not check whether a colleague already listed this one.', 'STORE_FILL_UNRECOGNISED'],
    ['Something the operator has never seen', 'STORE_FILL_UNRECOGNISED'],
  ])('fails closed on %j as %s', (text, code) => {
    expect(classifyFillBanner(text, 'dreidas-info')).toEqual({ state: 'failed', code });
  });
  it('treats the error class as a failure even with a "Filled" text', () => {
    expect(classifyFillBanner('Filled 8 fields.', 'dreidas-banner dreidas-err')).toEqual({ state: 'failed', code: 'STORE_FILL_FAILED' });
    expect(classifyFillBanner('Filled 8 fields.', 'dreidas-errata')).toEqual({ state: 'filled', attention: [] });
  });
  it('is filled, with an attention code for skipped fields', () => {
    expect(classifyFillBanner('Filled 8 fields, 7 skipped. Check before you post.', 'dreidas-info')).toEqual({ state: 'filled', attention: ['STORE_FIELDS_SKIPPED:7'] });
    expect(classifyFillBanner('Filled 8 fields.', 'dreidas-ok')).toEqual({ state: 'filled', attention: [] });
  });
  it('D59: a listing by a colleague does not stop the post; it is kept as an attention code', () => {
    expect(classifyFillBanner('Trainer D posted this today. Check before you publish. Filled 8 fields, added 20 photos.', 'dreidas-warn')).toEqual({ state: 'filled', attention: ['STORE_COLLEAGUE_LISTED'] });
    expect(classifyFillBanner('Trainer D posted this Dec 1, Maria filled it today. Check before you publish. Filled 8 fields, 2 skipped (see panel).', 'dreidas-warn')).toEqual({
      state: 'filled',
      attention: ['STORE_COLLEAGUE_LISTED', 'STORE_FIELDS_SKIPPED:2'],
    });
    expect(classifyFillBanner('Maria filled this yesterday and may not have published. Check before you publish. Filled 1 field.', '')).toEqual({ state: 'filled', attention: ['STORE_COLLEAGUE_LISTED'] });
  });
  it('D59: a colleague warning over a failed fill is still a failure', () => {
    expect(classifyFillBanner('Trainer D posted this today. Check before you publish. Could not fill the form (see panel for details). Fill it by hand or reload and try again from the panel.', 'dreidas-err')).toEqual({ state: 'failed', code: 'STORE_FILL_FAILED' });
    expect(classifyFillBanner('Trainer D posted this today. Check before you publish. Filled 8 fields.', 'dreidas-banner dreidas-err')).toEqual({ state: 'failed', code: 'STORE_FILL_FAILED' });
  });
  it('D59: the registry not answering does not stop the post either', () => {
    expect(classifyFillBanner('Filled 8 fields. Review everything, check the photos, then publish yourself. Could not check whether a colleague already listed this one.', '')).toEqual({ state: 'filled', attention: ['STORE_REGISTRY_UNCHECKED'] });
  });
});

describe('classifyPublishBanner', () => {
  it('is pending until the text starts with "Posted"', () => {
    expect(classifyPublishBanner(null)).toBe('pending');
    expect(classifyPublishBanner('')).toBe('pending');
    expect(classifyPublishBanner('Publishing…')).toBe('pending');
  });
  it('tells a posted listing from one whose colleagues were not told (an attention note, never a retry)', () => {
    expect(classifyPublishBanner('Posted. Your colleagues will see it.')).toBe('posted');
    expect(classifyPublishBanner('  Posted, but your colleagues could not be told.')).toBe('posted_not_told');
  });
});

describe('comboMatches: a Year or Make dropdown by its W(textContent) (task str-7)', () => {
  it('matches the value after the label word, with any whitespace, and Make in any letter case', () => {
    expect(comboMatches('Year2021', 'Year', '2021', false)).toBe(true);
    expect(comboMatches('  Year \n 2021 ', 'Year', '2021', false)).toBe(true);
    expect(comboMatches('2021', 'Year', '2021', false)).toBe(true);
    expect(comboMatches('MakeHONDA', 'Make', 'Honda', true)).toBe(true);
    expect(comboMatches('Make Land  Rover', 'Make', 'Land Rover', true)).toBe(true);
  });
  it("still matches the Store's includes() when nothing but punctuation is left", () => {
    expect(comboMatches('Make: Toyota', 'Make', 'Toyota', true)).toBe(true);
    expect(comboMatches('Toyota Make', 'Make', 'Toyota', true)).toBe(true);
    expect(comboMatches('Year · 2021 ▾', 'Year', '2021', false)).toBe(true);
  });
  it('refuses another value, a second year or make, a longer word and an empty value', () => {
    expect(comboMatches('Year2020', 'Year', '2021', false)).toBe(false);
    expect(comboMatches('Year', 'Year', '2021', false)).toBe(false);
    expect(comboMatches('Year 2021 2020', 'Year', '2021', false)).toBe(false);
    expect(comboMatches('Year 20215', 'Year', '2021', false)).toBe(false);
    expect(comboMatches('Make Toyota Honda', 'Make', 'Toyota', true)).toBe(false);
    expect(comboMatches('Make Ramblers', 'Make', 'Ram', true)).toBe(false);
    expect(comboMatches('MakeHonda', 'Make', 'honda', false)).toBe(false);
    expect(comboMatches('Year', 'Year', ' ', false)).toBe(false);
  });
});

/** The form as readStoreForm reports it: one label per field unless a test changes it. */
const goodForm = (): FormRead => ({
  Year: [{ combo: 'Year2021', value: null }],
  Make: [{ combo: 'Make honda', value: null }],
  Model: [{ combo: null, value: 'Accord EX' }],
  Mileage: [{ combo: null, value: '12,345' }],
  Price: [{ combo: null, value: '$18,995' }],
  Description: [{ combo: null, value: `${DESCRIPTION}\n` }],
});

describe('formDiffs: the form Facebook shows against the approved package', () => {
  it('accepts a form that matches, with digits-only mileage and price and the description by hash', () => {
    expect(formDiffs(goodForm(), pkg())).toEqual({ unreadable: [], diffs: [] });
  });
  it('expects the mileage the Store writes: never under 300, so a new car with 0 miles shows 300', () => {
    const newCar = { ...goodForm(), Mileage: [{ combo: null, value: '300' }] };
    expect(formDiffs(newCar, pkg({ mileage: 0 }))).toEqual({ unreadable: [], diffs: [] });
    expect(formDiffs(newCar, pkg({ mileage: 12 }))).toEqual({ unreadable: [], diffs: [] });
    expect(formDiffs({ ...goodForm(), Mileage: [{ combo: null, value: '0' }] }, pkg({ mileage: 0 }))).toEqual({ unreadable: [], diffs: ['Mileage'] });
    expect(formDiffs(newCar, pkg({ mileage: 301 }))).toEqual({ unreadable: [], diffs: ['Mileage'] });
  });
  it('names a missing or duplicated label, and a label without its combobox or text field, as unreadable', () => {
    const f = goodForm();
    f.Year = [];
    f.Price.push({ combo: null, value: '$18,995' });
    expect(formDiffs(f, pkg())).toEqual({ unreadable: ['Year', 'Price'], diffs: [] });
    const g = goodForm();
    g.Make = [{ combo: null, value: 'Honda' }];
    g.Description = [{ combo: null, value: null }];
    expect(formDiffs(g, pkg())).toEqual({ unreadable: ['Make', 'Description'], diffs: [] });
  });
  it.each([
    ['Year', (f: FormRead) => (f.Year = [{ combo: 'Year2020', value: null }])],
    ['Year', (f: FormRead) => (f.Year = [{ combo: 'Year', value: null }])],
    ['Make', (f: FormRead) => (f.Make = [{ combo: 'MakeAcura', value: null }])],
    ['Model', (f: FormRead) => (f.Model = [{ combo: null, value: 'Accordion' }])],
    ['Mileage', (f: FormRead) => (f.Mileage = [{ combo: null, value: '12,346' }])],
    ['Price', (f: FormRead) => (f.Price = [{ combo: null, value: '$18,990' }])],
    ['Description', (f: FormRead) => (f.Description = [{ combo: null, value: 'another text' }])],
  ])('names a wrong %s', (name, change) => {
    const f = goodForm();
    change(f);
    expect(formDiffs(f, pkg())).toEqual({ unreadable: [], diffs: [name] });
  });
  it('never accepts the description when the package has no approved hash', () => {
    expect(formDiffs(goodForm(), pkg({ expected_description_sha256: undefined }))).toEqual({ unreadable: [], diffs: ['Description'] });
  });
});

describe('formEvidence: what a refusal reports for each failing field', () => {
  it('names the read value (cut at 80) for a dropdown or text field and the description by length, hash and its edges', () => {
    const f = goodForm();
    f.Year = [{ combo: `Year2020${'x'.repeat(100)}`, value: null }];
    const long = `${'a'.repeat(70)}MIDDLE${'z'.repeat(70)}`;
    f.Description = [{ combo: null, value: long }];
    f.Price.push({ combo: null, value: '$1' });
    const ev = formEvidence(f, pkg(), formDiffs(f, pkg()));
    expect(ev.map((e) => [e.field, e.problem, e.labels_found])).toEqual([
      ['Year', 'mismatch', 1],
      ['Price', 'unreadable', 2],
      ['Description', 'mismatch', 1],
    ]);
    expect(ev[0]).toMatchObject({ expected: '2021', read: [`Year2020${'x'.repeat(72)}`] });
    expect(ev[1]).toMatchObject({ expected: '18995', read: ['$18,995', '$1'] });
    expect(ev[2]).toMatchObject({
      expected_sha256: SHA,
      found: true,
      description: [{ found: true, length: long.length, sha256: descriptionSha256(long), first_60: 'a'.repeat(60), last_60: 'z'.repeat(60) }],
    });
    expect(JSON.stringify(ev)).not.toContain('MIDDLE');
  });
  it('reports a description label without a text field, and a missing one, as not found', () => {
    const f = goodForm();
    f.Description = [{ combo: null, value: null }];
    expect(formEvidence(f, pkg(), formDiffs(f, pkg()))).toEqual([
      { field: 'Description', problem: 'unreadable', labels_found: 1, expected_sha256: SHA, found: false, description: [{ found: false, length: null, sha256: null, first_60: null, last_60: null }] },
    ]);
    f.Description = [];
    expect(formEvidence(f, pkg(), formDiffs(f, pkg()))[0]).toMatchObject({ labels_found: 0, found: false, description: [] });
  });
});

describe('the pre-publish form check on a real page (task str-7: the fields found as the Store finds them)', () => {
  const ORIGIN = 'http://fake-create.test';
  const CREATE_URL = `${ORIGIN}/marketplace/create/vehicle?ref=SECRETQUERY`;
  const COOKIE = 'COOKIEVALUE1234567890';
  const HANDLE = 'Owner Handle Person';
  type Values = { year?: string; make?: string; model?: string; mileage?: string; price?: string; description?: string };
  const DEFAULTS: Required<Values> = { year: '2021', make: 'Honda', model: 'Accord EX', mileage: '12,345', price: '$18,995', description: DESCRIPTION };
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  /** The Store's real shape: nested spans, a decorative first span, the dropdown value as text inside the combobox. */
  const realCombo = (label: string, value: string) =>
    `<label role="combobox"><div>\n <div><span dir="auto"><span>${label}</span></span></div>\n <div><span dir="auto">${esc(value)}</span></div></div><i aria-hidden="true"></i></label>`;
  const realText = (label: string, value: string, tag: 'input' | 'textarea' = 'input') =>
    `<label><span class="icon"></span><div><span dir="auto"><span>${label}</span></span></div><div>${tag === 'input' ? `<input type="text" value="${esc(value)}">` : `<textarea>${esc(value)}</textarea>`}</div></label>`;
  /** The old fixture shape: the first span is the label, the dropdown value in span.v. */
  const oldCombo = (label: string, value: string) => `<label role="combobox"><span>${label}</span><span class="v">${esc(value)}</span></label>`;
  const oldText = (label: string, value: string, tag: 'input' | 'textarea' = 'input') =>
    `<label><span>${label}</span>${tag === 'input' ? `<input type="text" value="${esc(value)}">` : `<textarea>${esc(value)}</textarea>`}</label>`;
  function formHtml(shape: 'real' | 'old', over: Values = {}, extra = '', omit: string[] = []): string {
    const v = { ...DEFAULTS, ...over };
    const [combo, text] = shape === 'real' ? [realCombo, realText] : [oldCombo, oldText];
    return `<!doctype html><html><head><meta charset=utf-8><title>Create</title></head><body style="margin:0">
<div id="header" style="height:200px"><span>${HANDLE}</span><a href="/me">profile</a></div>
<div role="main"><div id="form" style="width:400px">
${combo('Vehicle type', 'Car/Truck')}${combo('Year', v.year)}${combo('Make', v.make)}
${[text('Model', v.model), omit.includes('Mileage') ? '' : text('Mileage', v.mileage), text('Price', v.price), text('Description', v.description, 'textarea')].join('')}
${extra}
<div role="button" aria-label="Publish" tabindex="0" onclick="window.__published=(window.__published||0)+1">Publish</div>
</div></div></body></html>`;
  }

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let root = '';
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    root = mkdtempSync(path.join(tmpdir(), 'meta-lister-str7-'));
  });
  afterAll(async () => {
    await browser?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  afterEach(async () => {
    await context?.close();
    context = undefined;
  });
  async function open(html: string): Promise<Page> {
    context = await browser!.newContext({ viewport: { width: 1000, height: 900 } });
    await context.addCookies([{ name: 'c_user', value: COOKIE, url: ORIGIN }]);
    await context.route('**/*', (route) => (route.request().url().startsWith(ORIGIN) ? route.fulfill({ status: 200, contentType: 'text/html', body: html }) : route.abort()));
    const page = await context.newPage();
    await page.goto(CREATE_URL);
    return page;
  }
  function deps(sub: string) {
    const lines: string[] = [];
    const dir = path.join(root, sub, 'evidence');
    return { lines, dir, d: { evidenceDir: dir, logger: createLogger({}, (l) => lines.push(l)), screenshotMs: 5_000 } };
  }
  const folders = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('form-mismatch-')) : []);
  const pngSize = (b: Buffer) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });

  it('reads the real-shaped form as the Store finds it, and passes it with no evidence written', async () => {
    const page = await open(formHtml('real'));
    const form = await readStoreForm(page);
    expect(form.Year).toEqual([{ combo: 'Year 2021', value: null }]);
    expect(form.Make).toEqual([{ combo: 'Make Honda', value: null }]);
    expect(form.Model).toEqual([{ combo: null, value: 'Accord EX' }]);
    expect(formDiffs(form, pkg())).toEqual({ unreadable: [], diffs: [] });
    const { d, dir, lines } = deps('match');
    await checkStoreForm(page, pkg(), d);
    expect(folders(dir)).toEqual([]);
    expect(lines).toEqual([]);
  });
  it('reads the old fixture shape the same way', async () => {
    const page = await open(formHtml('old'));
    const form = await readStoreForm(page);
    expect(form.Year).toEqual([{ combo: 'Year2021', value: null }]);
    expect(formDiffs(form, pkg())).toEqual({ unreadable: [], diffs: [] });
  });
  it.each(['real', 'old'] as const)('names a mismatch on the %s shape', async (shape) => {
    const page = await open(formHtml(shape, { year: '2020', make: 'Toyota', description: 'another text' }));
    expect(formDiffs(await readStoreForm(page), pkg())).toEqual({ unreadable: [], diffs: ['Year', 'Make', 'Description'] });
  });
  it.each(['real', 'old'] as const)('names a missing and a duplicated label as unreadable on the %s shape', async (shape) => {
    const page = await open(formHtml(shape, {}, shape === 'real' ? realText('Price', '$18,995') : oldText('Price', '$18,995'), ['Mileage']));
    expect(formDiffs(await readStoreForm(page), pkg())).toEqual({ unreadable: ['Mileage', 'Price'], diffs: [] });
  });
  it('finds a label only by a span whose trimmed text is exactly the label', async () => {
    const page = await open(formHtml('real').replace('<span>Model</span>', '<span>Model name</span>'));
    expect((await readStoreForm(page)).Model).toEqual([]);
  });

  it('refuses a mismatch definite (FAILED_NOT_SENT before Publish) and writes a 0600 report and form screenshot naming what was read', async () => {
    const page = await open(formHtml('real', { year: '2020', make: 'Toyota', description: 'another text that the Store wrote' }));
    const { d, dir, lines } = deps('mismatch');
    const err = await definiteFailure(checkStoreForm(page, pkg(), d));
    expect(err.reason).toBe('STORE_FORM_MISMATCH:Year,Make,Description');
    expect(adapter().definiteFailureBeforeEffectIsNotSent).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { __published?: number }).__published ?? 0)).toBe(0);
    const [name, ...more] = folders(dir);
    expect(more).toEqual([]);
    expect(name).toMatch(/^form-mismatch-\d{4}-\d{2}-\d{2}T\d{9}Z$/);
    expect(err.detail).toBe(name);
    const folder = path.join(dir, name!);
    expect(readdirSync(folder).sort()).toEqual(['create-form.png', 'report.json']);
    if (process.platform !== 'win32') {
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      for (const f of ['create-form.png', 'report.json']) expect(statSync(path.join(folder, f)).mode & 0o777).toBe(0o600);
    }
    const raw = readFileSync(path.join(folder, 'report.json'), 'utf8');
    const report = JSON.parse(raw) as { refusal: string; screenshot: string; fields: FormFieldEvidence[] };
    expect(report.refusal).toBe('STORE_FORM_MISMATCH:Year,Make,Description');
    expect(report.screenshot).toBe('create-form.png');
    expect(report.fields.map((f) => f.field)).toEqual(['Year', 'Make', 'Description']);
    expect(report.fields[0]).toMatchObject({ problem: 'mismatch', labels_found: 1, expected: '2021', read: ['Year 2020'] });
    expect(report.fields[1]).toMatchObject({ expected: 'Honda', read: ['Make Toyota'] });
    expect(report.fields[2]).toMatchObject({ found: true, description: [{ found: true, sha256: descriptionSha256('another text that the Store wrote'), first_60: 'another text that the Store wrote' }] });
    const png = readFileSync(path.join(folder, 'create-form.png'));
    expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
    // Clipped to the form's labels: narrower than the page and without the 200px header holding the account name.
    const box = await page.evaluate(() => {
      const ls = [...document.querySelectorAll('label')].filter((l) => [...l.querySelectorAll('span')].some((s) => ['Year', 'Make', 'Model', 'Mileage', 'Price', 'Description'].includes((s.textContent ?? '').trim())));
      const top = Math.min(...ls.map((l) => l.getBoundingClientRect().top));
      return { top, header: document.getElementById('header')!.getBoundingClientRect().bottom };
    });
    expect(box.top).toBeGreaterThanOrEqual(box.header);
    expect(pngSize(png).w).toBeLessThanOrEqual(400);
    for (const text of [raw, lines.join('\n')]) {
      expect(text).not.toContain(COOKIE);
      expect(text).not.toContain('SECRETQUERY');
      expect(text).not.toContain(HANDLE);
      expect(text).not.toContain('c_user');
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(name);
    expect(lines[0]).not.toContain('Toyota');
  });
  it('refuses an unreadable form the same way, with what each label held', async () => {
    const page = await open(formHtml('real', {}, realCombo('Year', '2021')));
    const { d, dir } = deps('unreadable');
    const err = await definiteFailure(checkStoreForm(page, pkg(), d));
    expect(err.reason).toBe('STORE_FORM_UNREADABLE:Year');
    const report = JSON.parse(readFileSync(path.join(dir, folders(dir)[0]!, 'report.json'), 'utf8')) as { fields: FormFieldEvidence[] };
    expect(report.fields).toEqual([{ field: 'Year', problem: 'unreadable', labels_found: 2, expected: '2021', read: ['Year 2021', 'Year 2021'] }]);
  });
  it('keeps the same definite refusal when the evidence cannot be written', async () => {
    const page = await open(formHtml('real', { price: '$1' }));
    const blocker = path.join(root, 'not-a-folder');
    writeFileSync(blocker, 'x');
    const lines: string[] = [];
    const err = await definiteFailure(checkStoreForm(page, pkg(), { evidenceDir: blocker, logger: createLogger({}, (l) => lines.push(l)), screenshotMs: 5_000 }));
    expect(err.reason).toBe('STORE_FORM_MISMATCH:Price');
    expect(err.detail).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('could not be written');
  });
});

describe('selling-page evidence when no published listing is identified (task str-8)', () => {
  const COOKIE = 'COOKIEVALUE0987654321';
  const HANDLE = 'Owner Handle Person';
  const INBOX = 'SECRET INBOX MESSAGE about the car';
  const ID = '123456789012345';
  const OTHER = '987654321098765';
  const QUERY = '?ref=SECRETQUERY&tracking=abc';
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const card = (id: string, lines: string[]) =>
    `<div class="card" style="height:90px"><a href="/marketplace/item/${id}/${QUERY}"><span>photo</span></a>${lines.map((l) => `<div><span dir="auto">${esc(l)}</span></div>`).join('')}</div>`;
  /** A selling page with the account's name in the header and the navigation, and a chat window outside the main region. */
  const sellingHtml = (cards: string) => `<!doctype html><html><head><meta charset=utf-8><title>Selling</title></head><body style="margin:0">
<div role="banner" style="height:150px"><span>${HANDLE}</span></div>
<div role="navigation" style="position:absolute;left:0;top:150px;width:200px;height:400px"><a href="/marketplace/profile/100012345/${QUERY}">${HANDLE}</a></div>
<div role="main" style="margin-left:220px;width:480px;min-height:300px"><h2>Your listings</h2><div id="list">${cards}</div></div>
<div role="complementary" style="position:fixed;right:0;bottom:0;width:250px;height:120px"><span dir="auto">${INBOX}</span></div>
</body></html>`;
  const itemHtml = `<!doctype html><html><body><div role="main"><h1>2021 Honda Accord EX</h1><span dir="auto">$18,995</span></div></body></html>`;
  const loginHtml = `<!doctype html><html><body><div role="main"><input type="password"></div></body></html>`;
  const REF = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Honda', model: 'Accord', price_usd: 18995 };

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let root = '';
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    root = mkdtempSync(path.join(tmpdir(), 'meta-lister-str8-'));
  });
  afterAll(async () => {
    await browser?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  afterEach(async () => {
    await context?.close();
    context = undefined;
  });
  /** A page on the account's own (fake) Facebook: every request answered locally, nothing reaches the network. */
  async function open(selling: string): Promise<{ page: Page; sellingLoads: () => number }> {
    let loads = 0;
    context = await browser!.newContext({ viewport: { width: 1000, height: 800 } });
    await context.addCookies([{ name: 'c_user', value: COOKIE, url: FACEBOOK_BASE_URL }]);
    await context.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.origin !== FACEBOOK_BASE_URL) return route.abort();
      if (u.pathname === '/marketplace/you/selling') {
        loads += 1;
        return route.fulfill({ status: 200, contentType: 'text/html', body: selling });
      }
      if (u.pathname === `/marketplace/item/${ID}/`) return route.fulfill({ status: 200, contentType: 'text/html', body: itemHtml });
      return route.fulfill({ status: 404, contentType: 'text/html', body: '<html><body>not found</body></html>' });
    });
    const page = await context.newPage();
    return { page, sellingLoads: () => loads };
  }
  const pageCtx = (page: Page): AdapterContext =>
    ({ page, account: { ...account(), expected_handle: HANDLE }, photoBytes: async () => Buffer.alloc(0) }) as unknown as AdapterContext;
  const TIMING = { pageRead: { capMs: 700, pollMs: 100 }, uiMs: 5_000, publishMs: 1_200, sellingReloadMs: 300 };
  function deps(sub: string) {
    const lines: string[] = [];
    const dir = path.join(root, sub, 'evidence');
    const logger = createLogger({}, (l) => lines.push(l));
    return { lines, dir, logger, a: adapter({ evidenceDir: dir, logger, timing: TIMING }) };
  }
  const folders = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('selling-read-')) : []);
  const pngSize = (b: Buffer) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });
  interface Report {
    kind: string;
    outcome: string;
    read: { state: string; reason?: string; cards: number; parsed: { id_shape: string; title: string; price: number }[] };
    page: {
      path_shape: string;
      main_found: boolean;
      selectors: Record<string, number>;
      item_links: number;
      cards: { href_shape: string; id_shape: string | null; lines: number; prices: number[]; title: string | null; kept: boolean; text: string }[];
      marketplace_link_shapes: string[];
      region_from: string | null;
    };
    screenshot: string | null;
    screenshot_note?: string;
  }
  /** The one folder, its 0700/0600 modes, and a report and log line with no cookie, query, handle, id or inbox text. */
  function evidence(dir: string, lines: string[]): { report: Report; png: Buffer | null } {
    const [name, ...more] = folders(dir);
    expect(more).toEqual([]);
    expect(name).toMatch(/^selling-read-\d{4}-\d{2}-\d{2}T\d{9}Z$/);
    const folder = path.join(dir, name!);
    const files = readdirSync(folder).sort();
    if (process.platform !== 'win32') {
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      for (const f of files) expect(statSync(path.join(folder, f)).mode & 0o777).toBe(0o600);
    }
    const raw = readFileSync(path.join(folder, 'report.json'), 'utf8');
    for (const text of [raw, lines.join('\n')]) {
      for (const secret of [COOKIE, 'c_user', 'SECRETQUERY', 'tracking', '?ref', HANDLE, INBOX, ID, OTHER, '100012345']) expect(text).not.toContain(secret);
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(name);
    const report = JSON.parse(raw) as Report;
    expect(files).toEqual(report.screenshot ? ['report.json', report.screenshot].sort() : ['report.json']);
    const png = report.screenshot ? readFileSync(path.join(folder, report.screenshot)) : null;
    if (png) expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
    return { report, png };
  }

  it('findListing with no matching card: still null (present:false), and a report and listing-region screenshot of what was read', async () => {
    const { page } = await open(sellingHtml(card(ID, ['2020 Toyota Camry SE', '$18,995', `Listed by ${HANDLE}`, 'Active'])));
    const { a, dir, lines } = deps('find-none');
    expect(await a.findListing(pageCtx(page), REF)).toBeNull();
    const { report, png } = evidence(dir, lines);
    expect(report).toMatchObject({ kind: 'selling_read_no_match', outcome: 'FIND_NO_MATCH', read: { state: 'ok', cards: 1 } });
    expect(report.read.parsed).toEqual([{ id_shape: '###############', title: '2020 Toyota Camry SE', price: 18995 }]);
    expect(report.page.path_shape).toBe('/marketplace/you/selling');
    expect(report.page.main_found).toBe(true);
    expect(report.page.selectors).toMatchObject({ '[role="main"]': 1, 'input[type="password"]': 0, 'span[dir="auto"]': 4, 'a[href*="/marketplace/item/"]': 1 });
    expect(report.page.item_links).toBe(1);
    expect(report.page.cards).toHaveLength(1);
    expect(report.page.cards[0]).toMatchObject({ href_shape: '/marketplace/item/###############/', id_shape: '###############', lines: 4, prices: [18995], title: '2020 Toyota Camry SE', kept: true });
    expect(report.page.cards[0]!.text).toContain('2020 Toyota Camry SE');
    expect(report.page.cards[0]!.text).toContain('[account]');
    expect(report.page.cards[0]!.text.length).toBeLessThanOrEqual(120);
    expect(report.page.marketplace_link_shapes).toEqual(['/marketplace/item/###############/']);
    expect(report.page.region_from).toBe('cards');
    expect(report.screenshot).toBe('selling-page.png');
    // Clipped to the listing region: inside the 480px main column, none of the 150px header.
    expect(pngSize(png!).w).toBeLessThanOrEqual(480);
    expect(pngSize(png!).h).toBeLessThanOrEqual(800 - 150);
  });

  it('findListing on an empty list (no item link at all): still null, the report says what the page held', async () => {
    const { page } = await open(sellingHtml(''));
    const { a, dir, lines } = deps('find-empty');
    expect(await a.findListing(pageCtx(page), REF)).toBeNull();
    const { report } = evidence(dir, lines);
    expect(report).toMatchObject({ outcome: 'FIND_NO_MATCH', read: { state: 'ok', cards: 0, parsed: [] } });
    expect(report.page.item_links).toBe(0);
    expect(report.page.cards).toEqual([]);
    expect(report.page.region_from).toBe('main');
    expect(report.screenshot).toBe('selling-page.png');
  });

  it('findListing with two matching cards: still AmbiguousListingError, with evidence', async () => {
    const two = ['2021 Honda Accord EX', '$18,995'];
    const { page } = await open(sellingHtml(card(ID, two) + card(OTHER, two)));
    const { a, dir, lines } = deps('find-ambiguous');
    await expect(a.findListing(pageCtx(page), REF)).rejects.toBeInstanceOf(AmbiguousListingError);
    const { report } = evidence(dir, lines);
    expect(report).toMatchObject({ outcome: 'FIND_AMBIGUOUS', read: { state: 'ok', cards: 2 } });
    expect(report.page.cards.map((c) => c.kept)).toEqual([true, true]);
  });

  it('findListing when a card cannot be read: still STORE_UI_FIND_UNAVAILABLE, with what each card held', async () => {
    const { page } = await open(sellingHtml(card(ID, ['2021 Honda Accord EX', 'Price on request'])));
    const { a, dir, lines } = deps('find-unreadable');
    await expect(a.findListing(pageCtx(page), REF)).rejects.toThrow('STORE_UI_FIND_UNAVAILABLE:list_not_rendered');
    const { report } = evidence(dir, lines);
    expect(report).toMatchObject({ outcome: 'FIND_UNAVAILABLE', read: { state: 'unavailable', reason: 'list_not_rendered', cards: 0 } });
    expect(report.page.cards[0]).toMatchObject({ prices: [], title: '2021 Honda Accord EX', kept: false });
  });

  it('findListing that matches writes no evidence and answers as before', async () => {
    const { page } = await open(sellingHtml(card(ID, ['2021 Honda Accord EX', '$18,995'])));
    const { a, dir, lines } = deps('find-match');
    expect(await a.findListing(pageCtx(page), REF)).toMatchObject({ external_listing_id: ID, status: 'ACTIVE' });
    expect(folders(dir)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('findListing on a login page: still SessionLostError, and no evidence of that page', async () => {
    const { page } = await open(loginHtml);
    const { a, dir, lines } = deps('find-login');
    await expect(a.findListing(pageCtx(page), REF)).rejects.toBeInstanceOf(SessionLostError);
    expect(folders(dir)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('findListing keeps its answer when the evidence cannot be written', async () => {
    const { page } = await open(sellingHtml(''));
    const blocker = path.join(root, 'not-a-folder');
    writeFileSync(blocker, 'x');
    const lines: string[] = [];
    const a = adapter({ evidenceDir: blocker, logger: createLogger({}, (l) => lines.push(l)), timing: TIMING });
    expect(await a.findListing(pageCtx(page), REF)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('could not be written');
  });

  it('identifyPublishedListing after Publish: still UNKNOWN STORE_PUBLISHED_LISTING_NOT_IDENTIFIED, one evidence folder, nothing resent', async () => {
    const { page, sellingLoads } = await open(sellingHtml(card(OTHER, ['2019 Ford Focus', '$9,999'])));
    const { dir, lines, logger } = deps('identify-none');
    const err = await identifyPublishedListing(page, pkg(), TIMING, { evidenceDir: dir, logger, screenshotMs: 5_000, redact: [HANDLE] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_NOT_IDENTIFIED');
    expect(sellingLoads()).toBeGreaterThanOrEqual(1);
    const { report } = evidence(dir, lines);
    expect(report).toMatchObject({ kind: 'selling_read_no_match', outcome: 'STORE_PUBLISHED_LISTING_NOT_IDENTIFIED', read: { state: 'ok', cards: 1 } });
    expect(report.page.cards[0]).toMatchObject({ title: '2019 Ford Focus', prices: [9999], kept: true });
    expect(report.screenshot).toBe('selling-page.png');
  });

  it('identifyPublishedListing with two matching cards: still UNKNOWN STORE_PUBLISHED_LISTING_AMBIGUOUS, with evidence', async () => {
    const two = ['2021 Honda Accord EX', '$18,995'];
    const { page } = await open(sellingHtml(card(ID, two) + card(OTHER, two)));
    const { dir, lines, logger } = deps('identify-ambiguous');
    const err = await identifyPublishedListing(page, pkg(), TIMING, { evidenceDir: dir, logger, screenshotMs: 5_000, redact: [HANDLE] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_AMBIGUOUS');
    expect(evidence(dir, lines).report.outcome).toBe('STORE_PUBLISHED_LISTING_AMBIGUOUS');
  });

  it('identifyPublishedListing that finds the listing answers its id and writes no evidence', async () => {
    const { page } = await open(sellingHtml(card(ID, ['2021 Honda Accord EX', '$18,995'])));
    const { dir, lines, logger } = deps('identify-match');
    expect(await identifyPublishedListing(page, pkg(), TIMING, { evidenceDir: dir, logger, screenshotMs: 5_000 })).toBe(ID);
    expect(folders(dir)).toEqual([]);
    expect(lines).toEqual([]);
  });
});

describe('createStoreUiFacebookAdapter: options', () => {
  it.each([
    [{ pilotAccountId: '' }, 'pilotAccountId is required'],
    [{ pilotAccountId: '   ' }, 'pilotAccountId is required'],
    [{ extensionId: 'not-an-id' }, 'extensionId must be a Chrome extension id'],
    [{ extensionId: EXT_ID.toUpperCase() }, 'extensionId must be a Chrome extension id'],
    [{ dealerOrigins: [] }, 'dealerOrigins must name at least one dealer site'],
    [{ dealerOrigins: ['fixture-dealer'] }, 'a dealer origin is not a URL'],
    [{ dealerOrigins: ['http://www.fixture-dealer.test'] }, 'every dealer origin must be an https origin'],
    [{ dealerOrigins: [`${DEALER}/`] }, 'every dealer origin must be an https origin'],
    [{ dealerOrigins: [`${DEALER}/used`] }, 'every dealer origin must be an https origin'],
    [{ bgScenePin: 'Curb' }, 'bgScenePin must be a Store scene id'],
    [{ bgScenePin: 'residential' }, 'bgScenePin must be a Store scene id'],
    [{ bgScenePin: '' }, 'bgScenePin must be a Store scene id'],
  ])('refuses %j', (over, message) => {
    expect(() => adapter(over as never)).toThrow(message);
  });
  it('is the Facebook adapter that needs the screen and never treats absence as proof', () => {
    const a = adapter();
    expect(a.platform).toBe('facebook_marketplace');
    expect(a.requiresScreenInput).toBe(true);
    expect(a.absenceIsDefinitive).toBe(false);
    expect(a.definiteFailureBeforeEffectIsNotSent).toBe(true);
    expect(typeof a.preflightCreateUi).toBe('function');
  });
});

describe('isBgPhotoIndexes: the sealed photo positions to edit', () => {
  it.each([[[1]], [[1, 2, 3]], [[2, 5, 10]], [[1, 2, 3, 4, 5, 6, 7, 8]]])('accepts %j', (v) => {
    expect(isBgPhotoIndexes(v)).toBe(true);
  });
  it.each([
    ['empty', []],
    ['zero', [0]],
    ['past 10', [11]],
    ['descending', [2, 1]],
    ['a duplicate', [1, 1]],
    ['a fraction', [1.5]],
    ['a string', ['1']],
    ['nine of them', [1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ['not an array', 3],
    ['null', null],
  ])('refuses %s', (_name, v) => {
    expect(isBgPhotoIndexes(v)).toBe(false);
  });
  it('caps an edit at the Store limit of 8 and scene ids at short lower-case words', () => {
    expect(BG_PHOTO_INDEXES_MAX).toBe(8);
    for (const s of ['curb', 'parkinglot', 'lot_2']) expect(BG_SCENE_ID.test(s)).toBe(true);
    for (const s of ['', 'Curb', '1curb', 'curb street', 'a'.repeat(33)]) expect(BG_SCENE_ID.test(s)).toBe(false);
  });
});

describe('preflightCreate: the package alone, before anything is sent', () => {
  const a = adapter();
  const code = (p: ListingPackage) => {
    try {
      a.preflightCreate!(p);
      return 'OK';
    } catch (err) {
      expect(err).toBeInstanceOf(PreconditionError);
      return (err as Error).message;
    }
  };
  it('accepts the approved package', () => {
    expect(code(pkg())).toBe('OK');
  });
  it.each([
    ['no source page', { source_url: undefined }, 'STORE_SOURCE_URL_MISSING'],
    ['an unparsable source', { source_url: 'not a url' }, 'STORE_SOURCE_NOT_ALLOWED'],
    ['an http source', { source_url: 'http://www.fixture-dealer.test/used/x.htm' }, 'STORE_SOURCE_NOT_ALLOWED'],
    ['credentials in the source', { source_url: 'https://user:pw@www.fixture-dealer.test/used/x.htm' }, 'STORE_SOURCE_NOT_ALLOWED'],
    ['another dealer', { source_url: 'https://www.pilot-toyota.example/used/x.htm' }, 'STORE_SOURCE_NOT_ALLOWED'],
    ['a look-alike host', { source_url: 'https://www.fixture-dealer.test.evil.example/used/x.htm' }, 'STORE_SOURCE_NOT_ALLOWED'],
    ['no approved description hash', { expected_description_sha256: undefined }, 'STORE_DESCRIPTION_SHA_MISSING'],
    ['an upper-case hash', { expected_description_sha256: SHA.toUpperCase() }, 'STORE_DESCRIPTION_SHA_MISSING'],
    ['a short hash', { expected_description_sha256: SHA.slice(1) }, 'STORE_DESCRIPTION_SHA_MISSING'],
    ['a VIN with an O', { vin: '1M8GDM9AXKP04278O' }, 'STORE_VIN_INVALID'],
    ['a 16-character VIN', { vin: '1M8GDM9AXKP04278' }, 'STORE_VIN_INVALID'],
    ['a zero price', { price_usd: 0 }, 'STORE_PRICE_INVALID'],
    ['a fractional price', { price_usd: 18995.5 }, 'STORE_PRICE_INVALID'],
    ['a fractional year', { year: 2021.5 }, 'FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE'],
    ['a blank make', { make: '  ' }, 'FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE'],
    ['a blank model', { model: '' }, 'FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE'],
  ])('refuses %s', (_name, over, expected) => {
    expect(code(pkg(over as Partial<ListingPackage>))).toBe(expected);
  });
  it('checks the source before the hash (the first failing rule names the code)', () => {
    expect(code(pkg({ source_url: undefined, expected_description_sha256: undefined, vin: 'x' }))).toBe('STORE_SOURCE_URL_MISSING');
  });
  it.each([
    ['a scene without indexes', { bg_scene: 'curb' }, 'STORE_BG_FIELDS_INCOMPLETE'],
    ['indexes without a scene', { bg_photo_indexes: [1] }, 'STORE_BG_FIELDS_INCOMPLETE'],
    ["the scene 'off'", { bg_scene: 'off', bg_photo_indexes: [1] }, 'STORE_BG_SCENE_INVALID'],
    ['an upper-case scene', { bg_scene: 'Curb', bg_photo_indexes: [1] }, 'STORE_BG_SCENE_INVALID'],
    ['a scene the Store does not have', { bg_scene: 'residential', bg_photo_indexes: [1] }, 'STORE_BG_SCENE_INVALID'],
    ['a null scene', { bg_scene: null, bg_photo_indexes: [1] }, 'STORE_BG_SCENE_INVALID'],
    ['no indexes', { bg_scene: 'curb', bg_photo_indexes: [] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['index 0', { bg_scene: 'curb', bg_photo_indexes: [0] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['index 11', { bg_scene: 'curb', bg_photo_indexes: [11] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['descending indexes', { bg_scene: 'curb', bg_photo_indexes: [2, 1] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['a repeated index', { bg_scene: 'curb', bg_photo_indexes: [1, 1] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['a fractional index', { bg_scene: 'curb', bg_photo_indexes: [1.5] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['nine indexes', { bg_scene: 'curb', bg_photo_indexes: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
    ['an index that is not an array', { bg_scene: 'curb', bg_photo_indexes: 1 }, 'STORE_BG_PHOTO_INDEXES_INVALID'],
  ])('refuses %s', (_name, over, expected) => {
    expect(code(pkg(over as unknown as Partial<ListingPackage>))).toBe(expected);
  });
  it('accepts a valid background package', () => {
    expect(code(pkg({ bg_scene: 'curb', bg_photo_indexes: [1, 3] }))).toBe('OK');
  });

  // fix-unattended-store-description-sha (D47): an UNATTENDED create carries description_check UNATTENDED_V1 and no
  // approved hash; the operator reads and guards the Store's own text at Fill instead. Everything else stays required.
  const unattended = (over: Partial<ListingPackage> = {}) => pkg({ expected_description_sha256: undefined, description_check: DESCRIPTION_CHECK_UNATTENDED, ...over });
  it('accepts an unattended package without an approved hash', () => {
    expect(code(unattended())).toBe('OK');
  });
  it('still refuses a supervised package without a hash (no marker), and an unknown marker value', () => {
    expect(code(pkg({ expected_description_sha256: undefined }))).toBe('STORE_DESCRIPTION_SHA_MISSING');
    expect(code(pkg({ expected_description_sha256: undefined, description_check: 'UNATTENDED_V2' as never }))).toBe('STORE_DESCRIPTION_SHA_MISSING');
    expect(code(pkg({ expected_description_sha256: undefined, description_check: 'unattended_v1' as never }))).toBe('STORE_DESCRIPTION_SHA_MISSING');
  });
  it('still enforces an approved hash when an unattended package carries one: a malformed hash is refused', () => {
    expect(code(unattended({ expected_description_sha256: SHA }))).toBe('OK');
    expect(code(unattended({ expected_description_sha256: SHA.toUpperCase() }))).toBe('STORE_DESCRIPTION_SHA_MISSING');
  });
  it.each([
    ['no source page', { source_url: undefined }, 'STORE_SOURCE_URL_MISSING'],
    ['another dealer', { source_url: 'https://www.pilot-toyota.example/used/x.htm' }, 'STORE_SOURCE_NOT_ALLOWED'],
    ['an invalid VIN', { vin: '1M8GDM9AXKP04278O' }, 'STORE_VIN_INVALID'],
    ['a zero price', { price_usd: 0 }, 'STORE_PRICE_INVALID'],
    ['a blank model', { model: '' }, 'FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE'],
  ])('keeps the other rules for an unattended package: refuses %s', (_name, over, expected) => {
    expect(code(unattended(over as Partial<ListingPackage>))).toBe(expected);
  });
});

describe('unattendedDescriptionProblem: the guards on the Store text an unattended create types (D47)', () => {
  const p = pkg({ expected_description_sha256: undefined, description_check: DESCRIPTION_CHECK_UNATTENDED });
  const good = 'Clean 2021 Honda Accord EX, one owner.\nCall us today.';
  it('accepts a text naming the year, make and model as whole words, in any letter case', () => {
    expect(unattendedDescriptionProblem(good, p)).toBeNull();
    expect(unattendedDescriptionProblem('2021 HONDA accord with low miles', p)).toBeNull();
  });
  it('matches a hyphenated make or model however the text separates it', () => {
    const f = pkg({ make: 'Mercedes-Benz', model: 'GLC 300' });
    expect(unattendedDescriptionProblem('This 2021 Mercedes Benz GLC-300 is ready.', f)).toBeNull();
  });
  it('accepts a text naming the VIN instead', () => {
    expect(unattendedDescriptionProblem(`VIN ${p.vin}, priced to sell.`, p)).toBeNull();
  });
  it('refuses an empty or blank text', () => {
    expect(unattendedDescriptionProblem('', p)).toBe('STORE_UNATTENDED_DESCRIPTION_EMPTY');
    expect(unattendedDescriptionProblem(' \r\n\t ', p)).toBe('STORE_UNATTENDED_DESCRIPTION_EMPTY');
  });
  it('refuses a text longer than the Marketplace limit (CRLF counted as LF, trimmed)', () => {
    const at = `${good} ${'x'.repeat(MARKETPLACE_DESCRIPTION_MAX - good.length - 1)}`;
    expect(at.length).toBe(MARKETPLACE_DESCRIPTION_MAX);
    expect(unattendedDescriptionProblem(`  ${at}\r\n`, p)).toBeNull();
    expect(unattendedDescriptionProblem(`${at}y`, p)).toBe('STORE_UNATTENDED_DESCRIPTION_TOO_LONG');
  });
  it.each([
    ['another year', 'Clean 2019 Honda Accord EX.'],
    ['another make', 'Clean 2021 Toyota Accord EX.'],
    ['another model', 'Clean 2021 Honda Civic EX.'],
    ['the model only inside a longer word', 'Clean 2021 Honda Accordion.'],
    ['the year only inside a number', 'Clean 202199 Honda Accord.'],
    ['a generic text', 'One owner, clean history, serviced at the dealership.'],
  ])('refuses a text that is not this vehicle: %s', (_name, text) => {
    expect(unattendedDescriptionProblem(text, p)).toBe('STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE');
  });
});

describe("Facebook's identity hold on the selling page (task str-9)", () => {
  it('identityHold: matches the live phrase in any letter case and spacing, nothing else', () => {
    expect(IDENTITY_HOLD_PHRASE).toBe('Confirm your identity to publish');
    expect(identityHold('Confirm your identity to publish this and any future listings\n2024 Toyota RAV4')).toBe(true);
    expect(identityHold(FAKE_IDENTITY_HOLD_TEXT)).toBe(true);
    expect(identityHold('  CONFIRM   your\n identity to\tPUBLISH  this')).toBe(true);
    expect(identityHold('confirm your identity to publish')).toBe(true);
    expect(identityHold('Active - Listed on 11/19\n0 clicks on listing')).toBe(false);
    expect(identityHold('Confirm your identity')).toBe(false);
    expect(identityHold('Confirm your email to publish')).toBe(false);
    expect(identityHold('')).toBe(false);
  });

  const ID = '123456789012345';
  const HANDLE = 'Owner Handle Person';
  const REF = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Honda', model: 'Accord', price_usd: 18995 };
  const itemHtml = `<!doctype html><html><body><div role="main"><h1>2021 Honda Accord EX</h1><span dir="auto">$18,995</span></div></body></html>`;
  const HELD = sellingPage([{ id: ID, title: '2021 Honda Accord EX', price: 18995, identityHold: true }]);
  const HELD_OTHER = sellingPage([{ id: ID, title: '2019 Ford Focus', price: 9999, identityHold: true }]);
  const CLEAR = sellingPage([{ id: ID, title: '2019 Ford Focus', price: 9999 }]);
  const TIMING = { pageRead: { capMs: 700, pollMs: 100 }, uiMs: 5_000, publishMs: 1_200, sellingReloadMs: 300, serviceWorkerMs: 300 };

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let root = '';
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    root = mkdtempSync(path.join(tmpdir(), 'meta-lister-str9-'));
  });
  afterAll(async () => {
    await browser?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  afterEach(async () => {
    await context?.close();
    context = undefined;
  });
  /** The account's own (fake) Facebook, answered locally; `selling` can change between reads. Records every path asked for. */
  async function open(initial: string): Promise<{ page: Page; asked: string[]; setSelling: (html: string) => void }> {
    let selling = initial;
    const asked: string[] = [];
    context = await browser!.newContext({ viewport: { width: 1000, height: 800 } });
    await context.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.origin !== FACEBOOK_BASE_URL) return route.abort();
      asked.push(u.pathname);
      if (u.pathname === '/marketplace/you/selling') return route.fulfill({ status: 200, contentType: 'text/html', body: selling });
      if (u.pathname === `/marketplace/item/${ID}/`) return route.fulfill({ status: 200, contentType: 'text/html', body: itemHtml });
      return route.fulfill({ status: 404, contentType: 'text/html', body: '<html><body>not found</body></html>' });
    });
    const page = await context.newPage();
    return {
      page,
      asked,
      setSelling: (html) => {
        selling = html;
      },
    };
  }
  const pageCtx = (page: Page, screen?: AdapterContext['screen']): AdapterContext =>
    ({ page, account: { ...account(), expected_handle: HANDLE }, photoBytes: async () => Buffer.alloc(0), ...(screen ? { screen } : {}) }) as unknown as AdapterContext;
  function deps(sub: string) {
    const lines: string[] = [];
    const dir = path.join(root, sub, 'evidence');
    const logger = createLogger({}, (l) => lines.push(l));
    return { lines, dir, logger, a: adapter({ evidenceDir: dir, logger, timing: TIMING }) };
  }
  const reports = (dir: string) =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((n) => n.startsWith('selling-read-'))
          .map((n) => JSON.parse(readFileSync(path.join(dir, n, 'report.json'), 'utf8')) as Record<string, unknown>)
      : [];
  const rejection = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => undefined,
      (e: unknown) => e,
    );

  it('a create on a held account: preflightCreateUi pauses it (CHALLENGED, the checkpoint path) before the Store panel opens, and nothing is clicked', async () => {
    const { page, asked } = await open(HELD);
    const { a, lines } = deps('create-held');
    const err = await rejection(a.preflightCreateUi!(pageCtx(page), pkg()));
    expect(err).toBeInstanceOf(SessionLostError);
    expect((err as SessionLostError).state).toBe('CHALLENGED');
    expect((err as Error).message).toContain(FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED);
    // Read only: the selling page and nothing else; no panel or dealer page opened; the notice link never followed.
    expect(asked.length).toBeGreaterThanOrEqual(1);
    expect(asked.every((p) => p === '/marketplace/you/selling')).toBe(true);
    expect(context!.pages()).toHaveLength(1);
    expect(lines.some((l) => l.includes(FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED))).toBe(true);
    for (const l of lines) expect(l).not.toContain(HANDLE);
    // The act refuses too, definite (FAILED_NOT_SENT), before it uses the page or spends the scope.
    const scope = attempt();
    const act = await definiteFailure(a.createListing(ctx(PILOT, { screen: SCREEN, scope }), pkg()));
    expect(act.reason).toBe(FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED);
    expect(consumeAttemptScope(scope)).toBe(true);
    // Every next job of the account stops at the session check while the notice is shown (no further jobs).
    expect(await a.checkSession(pageCtx(page))).toBe('CHALLENGED');
    expect(asked).not.toContain(FAKE_IDENTITY_HOLD_PATH);
  });

  it('a create on an account without the notice passes the hold check (it stops later, at the missing Store extension)', async () => {
    const { page, asked } = await open(CLEAR);
    const { a } = deps('create-clear');
    const err = await rejection(a.preflightCreateUi!(pageCtx(page), pkg()));
    expect(err).toBeInstanceOf(PreconditionError);
    expect((err as Error).message).toBe('STORE_EXTENSION_NOT_LOADED');
    expect(asked).toContain('/marketplace/you/selling');
  });

  it('once the salesperson cleared the notice, the account goes ahead again', async () => {
    const { page, setSelling } = await open(HELD);
    const { a } = deps('create-cleared');
    expect(await rejection(a.preflightCreateUi!(pageCtx(page), pkg()))).toBeInstanceOf(SessionLostError);
    setSelling(CLEAR);
    const err = await rejection(a.preflightCreateUi!(pageCtx(page), pkg()));
    expect((err as Error).message).toBe('STORE_EXTENSION_NOT_LOADED');
    const act = await definiteFailure(a.createListing(ctx(PILOT), pkg()));
    expect(act.reason).toBe('SCREEN_CONTEXT_MISSING');
  });

  it('after Publish, the notice keeps UNKNOWN STORE_PUBLISHED_LISTING_NOT_IDENTIFIED, records identity_hold:true and flags the account', async () => {
    const { page, asked } = await open(HELD_OTHER);
    const { dir, logger } = deps('identify-held');
    let flagged = 0;
    const err = await rejection(
      identifyPublishedListing(page, pkg(), TIMING, {
        evidenceDir: dir,
        logger,
        screenshotMs: 5_000,
        redact: [HANDLE],
        onIdentityHold: () => {
          flagged += 1;
        },
      }),
    );
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_NOT_IDENTIFIED');
    expect(flagged).toBeGreaterThanOrEqual(1);
    const [report, ...more] = reports(dir);
    expect(more).toEqual([]);
    expect(report).toMatchObject({ outcome: 'STORE_PUBLISHED_LISTING_NOT_IDENTIFIED', identity_hold: true });
    expect(asked).not.toContain(FAKE_IDENTITY_HOLD_PATH);
  });

  it('after Publish, a listing identified on a held page still answers its id; the account is flagged, no evidence written', async () => {
    const { page, asked } = await open(HELD);
    const { dir, logger } = deps('identify-held-match');
    let flagged = 0;
    const id = await identifyPublishedListing(page, pkg(), TIMING, {
      evidenceDir: dir,
      logger,
      screenshotMs: 5_000,
      onIdentityHold: () => {
        flagged += 1;
      },
    });
    expect(id).toBe(ID);
    expect(flagged).toBe(1);
    expect(reports(dir)).toEqual([]);
    expect(asked).not.toContain(FAKE_IDENTITY_HOLD_PATH);
  });

  it('the reconcile lookup on a held page keeps its answer, notes identity_hold:true and flags the account', async () => {
    const { page, asked } = await open(HELD_OTHER);
    const { a, dir } = deps('find-held');
    expect(await a.findListing(pageCtx(page), REF)).toBeNull();
    expect(reports(dir)).toEqual([expect.objectContaining({ outcome: 'FIND_NO_MATCH', identity_hold: true })]);
    expect(await a.checkSession(pageCtx(page))).toBe('CHALLENGED');
    expect(asked).not.toContain(FAKE_IDENTITY_HOLD_PATH);
  });

  it('the reconcile lookup that matches on a held page still answers the listing, and flags the account', async () => {
    const { page, asked } = await open(HELD);
    const { a, dir } = deps('find-held-match');
    expect(await a.findListing(pageCtx(page), REF)).toMatchObject({ external_listing_id: ID, status: 'ACTIVE' });
    expect(reports(dir)).toEqual([]);
    expect(await a.checkSession(pageCtx(page))).toBe('CHALLENGED');
    expect(asked).not.toContain(FAKE_IDENTITY_HOLD_PATH);
  });
});

describe('preflightCreateUi: refusals before it opens anything', () => {
  const code = async (p: Promise<void>) => {
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(PreconditionError);
    return (err as Error).message;
  };
  it('refuses another account with the not-the-pilot message', async () => {
    expect(await code(adapter().preflightCreateUi!(ctx('acc_other'), pkg()))).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
  });
  it('refuses a package the preflight would refuse, with the same code', async () => {
    expect(await code(adapter().preflightCreateUi!(ctx(), pkg({ source_url: undefined })))).toBe('STORE_SOURCE_URL_MISSING');
    expect(await code(adapter().preflightCreateUi!(ctx(), pkg({ bg_scene: 'curb' })))).toBe('STORE_BG_FIELDS_INCOMPLETE');
  });
});

describe('createListing: definite failures before the operator opens anything', () => {
  it('refuses another account, before it looks at the screen or spends the scope', async () => {
    const scope = attempt();
    const err = await definiteFailure(adapter().createListing(ctx('acc_other', { screen: SCREEN, scope }), pkg()));
    expect(err.reason).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
    expect(consumeAttemptScope(scope)).toBe(true);
  });
  it('refuses without the screen context', async () => {
    const err = await definiteFailure(adapter().createListing(ctx(), pkg()));
    expect(err.reason).toBe('SCREEN_CONTEXT_MISSING');
  });
  it.each([
    ['a test scope', () => createTestScope()],
    ['an inspection scope', () => createInspectionScope()],
  ])('refuses %s in place of an attempt scope', async (_name, make) => {
    const err = await definiteFailure(adapter().createListing(ctx(PILOT, { screen: SCREEN, scope: make() as unknown as AttemptScope }), pkg()));
    expect(err.reason).toBe('SCREEN_CONTEXT_MISSING');
  });
  it('refuses an attempt scope that was already used', async () => {
    const scope = attempt();
    expect(consumeAttemptScope(scope)).toBe(true);
    const err = await definiteFailure(adapter().createListing(ctx(PILOT, { screen: SCREEN, scope }), pkg()));
    expect(err.reason).toBe('SCOPE_ALREADY_USED');
  });
  it('spends the scope, then refuses a package the preflight would refuse', async () => {
    const scope = attempt();
    const err = await definiteFailure(adapter().createListing(ctx(PILOT, { screen: SCREEN, scope }), pkg({ source_url: 'https://www.pilot-toyota.example/used/x.htm' })));
    expect(err.reason).toBe('STORE_SOURCE_NOT_ALLOWED');
    expect(consumeAttemptScope(scope)).toBe(false);
    const again = await definiteFailure(adapter().createListing(ctx(PILOT, { screen: SCREEN, scope }), pkg()));
    expect(again.reason).toBe('SCOPE_ALREADY_USED');
  });
  it('carries only a fixed code, never page or account text', async () => {
    const err = await definiteFailure(adapter().createListing(ctx('acc_secret_name', { screen: SCREEN, scope: attempt() }), pkg()));
    expect(err.message).not.toContain('acc_secret_name');
    expect(err.detail).toBeUndefined();
  });
});

describe('the other adapter methods', () => {
  const ref = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Honda', model: 'Accord', price_usd: 18995 };
  it('findListing refuses another account and an incomplete reference before navigating', async () => {
    const a = adapter();
    await expect(a.findListing(ctx('acc_other'), ref)).rejects.toThrow(FACEBOOK_NOT_PILOT_MESSAGE);
    await expect(a.findListing(ctx('acc_other'), ref)).rejects.toBeInstanceOf(PreconditionError);
    await expect(a.findListing(ctx(), { ...ref, year: undefined } as never)).rejects.toThrow('FACEBOOK_FIND_NEEDS_YEAR_MAKE_MODEL_PRICE');
  });
  // Task fbw-1: the reads refuse another account as a precondition (nothing opened); the actions refuse it as a definite
  // failure (the executor ends the job NOT_SENT, nothing clicked). The page proxy throws on any use, so each refusal
  // below provably happens before the page is touched.
  it.each([['getListing'], ['readInbox'], ['findReply']])('%s refuses an account outside the pilot list before reading', async (method) => {
    const fn = (adapter() as unknown as Record<string, (c: AdapterContext, ...rest: unknown[]) => Promise<unknown>>)[method]!;
    await expect(fn(ctx('acc_other'), '123456789012345', null, 'Hi')).rejects.toThrow(FACEBOOK_NOT_PILOT_MESSAGE);
    await expect(fn(ctx('acc_other'), '123456789012345', null, 'Hi')).rejects.toBeInstanceOf(PreconditionError);
  });
  it.each([['updateListing'], ['retireListing'], ['sendReply']])('%s refuses an account outside the pilot list as a definite failure, scope untouched', async (method) => {
    const fn = (adapter() as unknown as Record<string, (c: AdapterContext, ...rest: unknown[]) => Promise<unknown>>)[method]!;
    const scope = attempt();
    const err = await definiteFailure(fn(ctx('acc_other', { screen: SCREEN, scope }), '123456789012345', 'Hi'));
    expect(err.reason).toBe('STORE_UI_NOT_PILOT');
    expect(consumeAttemptScope(scope)).toBe(true);
  });
  it('updateListing stays unsupported: a definite failure before anything is clicked', async () => {
    const scope = attempt();
    const err = await definiteFailure(adapter().updateListing(ctx(PILOT, { screen: SCREEN, scope }), '123456789012345', pkg()));
    expect(err.reason).toBe(STORE_UI_UPDATE_NOT_SUPPORTED);
    expect(consumeAttemptScope(scope)).toBe(true);
  });
  const retireTarget = { external_listing_id: '123456789012345', vin: ref.vin, stock_number: 'S1', year: 2021, make: 'Honda', model: 'Accord', price_usd: 18995 };
  it('retireListing without this attempt scope fails definite before any page use', async () => {
    const a = adapter({ retireTarget: () => retireTarget });
    expect((await definiteFailure(a.retireListing(ctx(), '123456789012345'))).reason).toBe('STORE_UI_ATTEMPT_SCOPE_MISSING');
    for (const scope of [createInspectionScope(), createTestScope()] as unknown as AttemptScope[]) {
      expect((await definiteFailure(a.retireListing(ctx(PILOT, { screen: SCREEN, scope }), '123456789012345'))).reason).toBe('STORE_UI_ATTEMPT_SCOPE_MISSING');
    }
  });
  it.each([
    ['no resolver', undefined],
    ['a resolver answering null', () => null],
    ['a resolver that throws', () => {
      throw new Error('lookup failed');
    }],
    ['a resolver naming another listing', () => ({ ...retireTarget, external_listing_id: '999999999999999' })],
  ])('retireListing with %s fails definite before any click and leaves the scope unused', async (_name, resolver) => {
    const scope = attempt();
    const a = adapter(resolver ? { retireTarget: resolver as never } : {});
    const err = await definiteFailure(a.retireListing(ctx(PILOT, { screen: SCREEN, scope }), '123456789012345'));
    expect(err.reason).toBe('STORE_UI_RETIRE_TARGET_UNAVAILABLE');
    expect(consumeAttemptScope(scope)).toBe(true);
  });
  it('sendReply needs this attempt scope, unused: missing or spent fails definite before any page use', async () => {
    const a = adapter();
    expect((await definiteFailure(a.sendReply(ctx(), 'fb:123456789012345:111', 'Hi'))).reason).toBe('STORE_UI_ATTEMPT_SCOPE_MISSING');
    const inspect = createInspectionScope() as unknown as AttemptScope;
    expect((await definiteFailure(a.sendReply(ctx(PILOT, { screen: SCREEN, scope: inspect }), 'fb:123456789012345:111', 'Hi'))).reason).toBe('STORE_UI_ATTEMPT_SCOPE_MISSING');
    const spent = attempt();
    expect(consumeAttemptScope(spent)).toBe(true);
    expect((await definiteFailure(a.sendReply(ctx(PILOT, { screen: SCREEN, scope: spent }), 'fb:123456789012345:111', 'Hi'))).reason).toBe('STORE_UI_ATTEMPT_SCOPE_USED');
  });
  it('sendReply uses the scope once: a refusal after it is definite, and the scope cannot be used again', async () => {
    const scope = attempt();
    // An invalid thread id is refused before any page use (sendFacebookReply: REPLY_thread_id_invalid).
    const err = await definiteFailure(adapter().sendReply(ctx(PILOT, { screen: SCREEN, scope }), 'not-a-thread', 'Hi'));
    expect(err.reason).toMatch(/^REPLY_/);
    expect(consumeAttemptScope(scope)).toBe(false);
  });
});

describe('the real-shape selling page: cards without an item link, the id from the own profile (task str-10)', () => {
  const ID = '123456789012345';
  const OTHER = '987654321098765';
  const HANDLE = 'Owner Handle Person';
  const PROFILE_DIGITS = FAKE_PROFILE_PATH.replace(/\D/g, '');
  const REF = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Honda', model: 'Accord', price_usd: 18995 };
  const ACCORD: FakeListing = { id: ID, title: '2021 Honda Accord EX', price: 18995, renewTip: true };
  const FOCUS: FakeListing = { id: OTHER, title: '2019 Ford Focus SE', price: 9999 };
  const itemHtml = `<!doctype html><html><body><div role="main"><h1>2021 Honda Accord EX</h1><span dir="auto">$18,995</span><span dir="auto">Make</span><span dir="auto">Honda</span><span dir="auto">Model</span><span dir="auto">Accord</span></div></body></html>`;
  const TIMING = { pageRead: { capMs: 700, pollMs: 100 }, uiMs: 5_000, publishMs: 1_200, sellingReloadMs: 300, serviceWorkerMs: 300 };

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let root = '';
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    root = mkdtempSync(path.join(tmpdir(), 'meta-lister-str10-'));
  });
  afterAll(async () => {
    await browser?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  afterEach(async () => {
    await context?.close();
    context = undefined;
  });
  /** The account's own (fake) Facebook, answered locally: the selling page, the own profile page and one item page. */
  async function open(selling: string, profile: string = profilePage([])): Promise<{ page: Page; asked: string[] }> {
    const asked: string[] = [];
    context = await browser!.newContext({ viewport: { width: 1000, height: 800 } });
    await context.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.origin !== FACEBOOK_BASE_URL) return route.abort();
      asked.push(u.pathname);
      if (u.pathname === '/marketplace/you/selling') return route.fulfill({ status: 200, contentType: 'text/html', body: selling });
      if (u.pathname === FAKE_PROFILE_PATH) return route.fulfill({ status: 200, contentType: 'text/html', body: profile });
      if (u.pathname === `/marketplace/item/${ID}/`) return route.fulfill({ status: 200, contentType: 'text/html', body: itemHtml });
      return route.fulfill({ status: 404, contentType: 'text/html', body: '<html><body>not found</body></html>' });
    });
    return { page: await context.newPage(), asked };
  }
  const pageCtx = (page: Page): AdapterContext =>
    ({ page, account: { ...account(), expected_handle: HANDLE }, photoBytes: async () => Buffer.alloc(0) }) as unknown as AdapterContext;
  function deps(sub: string) {
    const lines: string[] = [];
    const dir = path.join(root, sub, 'evidence');
    const logger = createLogger({}, (l) => lines.push(l));
    return { lines, dir, logger, a: adapter({ evidenceDir: dir, logger, timing: TIMING }) };
  }
  const evidenceOf = (dir: string, logger: ReturnType<typeof createLogger>) => ({ evidenceDir: dir, logger, screenshotMs: 5_000, redact: [HANDLE] });
  /** Every report written, each checked free of the profile number, the listing ids, the handle and any query. */
  function reports(dir: string, lines: string[]): Record<string, unknown>[] {
    const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('selling-read-')) : [];
    return names.map((n) => {
      const raw = readFileSync(path.join(dir, n, 'report.json'), 'utf8');
      for (const text of [raw, lines.join('\n')]) for (const secret of [PROFILE_DIGITS, ID, OTHER, HANDLE]) expect(text).not.toContain(secret);
      return JSON.parse(raw) as Record<string, unknown>;
    });
  }
  const rejection = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => undefined,
      (e: unknown) => e,
    );

  it('identifyPublishedListing: one match on the selling page, its id from the one match on the own profile; no evidence', async () => {
    const { page, asked } = await open(realSellingPage([ACCORD, FOCUS]), profilePage([FOCUS, ACCORD]));
    const { dir, lines, logger } = deps('identify-profile');
    expect(await identifyPublishedListing(page, pkg(), TIMING, evidenceOf(dir, logger))).toBe(ID);
    expect(asked.every((p) => p === '/marketplace/you/selling' || p === FAKE_PROFILE_PATH)).toBe(true);
    expect(asked).toContain(FAKE_PROFILE_PATH);
    expect(reports(dir, lines)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('identifyPublishedListing: no id on the profile, the id from the opened own card when its item page shows the same year and price', async () => {
    // Seen live 2026-12-04: the profile page lists other sellers' items; opening the own card names the listing.
    const opens = (id: string) =>
      `<script>document.addEventListener('click', function (e) { if (e.target && e.target.textContent === '2021 Honda Accord EX') history.pushState({}, '', '?listing_id=${id}'); });</script>`;
    const { page, asked } = await open(realSellingPage([ACCORD, FOCUS]).replace('</body>', `${opens(ID)}</body>`), profilePage([FOCUS]));
    const { dir, lines, logger } = deps('identify-opened');
    expect(await identifyPublishedListing(page, pkg(), TIMING, evidenceOf(dir, logger))).toBe(ID);
    expect(asked).toContain(`/marketplace/item/${ID}/`);
    expect(reports(dir, lines)).toEqual([]);
    // An id whose item page is another listing (or none) is not taken.
    const wrong = await open(realSellingPage([ACCORD, FOCUS]).replace('</body>', `${opens(OTHER)}</body>`), profilePage([FOCUS]));
    const d2 = deps('identify-opened-wrong');
    const err = await rejection(identifyPublishedListing(wrong.page, pkg(), TIMING, evidenceOf(d2.dir, d2.logger)));
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_ID_UNAVAILABLE');
    expect(reports(d2.dir, d2.lines)[0]).toMatchObject({ profile_lookup: { opened: { state: 'item_unreadable', query_keys: ['listing_id'] } } });
  });

  it('identifyPublishedListing: one match and no id on the profile is UNKNOWN STORE_PUBLISHED_LISTING_ID_UNAVAILABLE, with evidence', async () => {
    const { page, asked } = await open(realSellingPage([ACCORD, FOCUS]), profilePage([FOCUS]));
    const { dir, lines, logger } = deps('identify-no-id');
    const err = await rejection(identifyPublishedListing(page, pkg(), TIMING, evidenceOf(dir, logger)));
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_ID_UNAVAILABLE');
    expect(asked.every((p) => p === '/marketplace/you/selling' || p === FAKE_PROFILE_PATH)).toBe(true);
    const [report, ...more] = reports(dir, lines);
    expect(more).toEqual([]);
    expect(report).toMatchObject({
      outcome: 'STORE_PUBLISHED_LISTING_ID_UNAVAILABLE',
      read: { state: 'ok', cards: 2, parsed: [{ id_shape: null, title: '2021 Honda Accord EX', price: 18995 }, { id_shape: null, title: '2019 Ford Focus SE', price: 9999 }] },
      profile_lookup: { link_found: true, state: 'ok', item_links: 1, matches: 0 },
      screenshot: 'selling-page.png',
    });
    const priceCards = (report!['page'] as { price_cards: { chain: { tag: string; attrs: string[] }[]; lines: string[]; listed_on: boolean }[] }).price_cards;
    expect(priceCards.length).toBeGreaterThanOrEqual(2);
    expect(priceCards.length).toBeLessThanOrEqual(3);
    const first = priceCards[0]!;
    expect(first.listed_on).toBe(true);
    expect(first.lines).toContain('2021 Honda Accord EX');
    expect(first.lines.length).toBeLessThanOrEqual(8);
    expect(first.chain[0]).toMatchObject({ tag: 'span', attrs: ['dir'] });
    expect(first.chain.length).toBeGreaterThanOrEqual(2);
  });

  it('identifyPublishedListing: no profile link is the same UNKNOWN, link_found false', async () => {
    const { page, asked } = await open(realSellingPage([ACCORD], { profilePath: null }));
    const { dir, lines, logger } = deps('identify-no-link');
    const err = await rejection(identifyPublishedListing(page, pkg(), TIMING, evidenceOf(dir, logger)));
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_ID_UNAVAILABLE');
    expect(asked.every((p) => p === '/marketplace/you/selling')).toBe(true);
    expect(reports(dir, lines)[0]).toMatchObject({ profile_lookup: { link_found: false } });
  });

  it('identifyPublishedListing: two matching cards are UNKNOWN STORE_PUBLISHED_LISTING_AMBIGUOUS, the profile never asked', async () => {
    const { page, asked } = await open(realSellingPage([ACCORD, { ...ACCORD, id: OTHER, renewTip: false }]), profilePage([ACCORD]));
    const { dir, lines, logger } = deps('identify-two');
    const err = await rejection(identifyPublishedListing(page, pkg(), TIMING, evidenceOf(dir, logger)));
    expect((err as ActionOutcomeUnknownError).reason).toBe('STORE_PUBLISHED_LISTING_AMBIGUOUS');
    expect(asked).not.toContain(FAKE_PROFILE_PATH);
    expect(reports(dir, lines)[0]).toMatchObject({ outcome: 'STORE_PUBLISHED_LISTING_AMBIGUOUS' });
  });

  it('findListing: one match, the id from the profile, then the item page as before (ACTIVE)', async () => {
    const { page, asked } = await open(realSellingPage([ACCORD, FOCUS]), profilePage([ACCORD]));
    const { a, dir, lines } = deps('find-profile');
    const found = await a.findListing!(pageCtx(page), REF);
    expect(found).toMatchObject({ external_listing_id: ID, status: 'ACTIVE', fields: { year: 2021, make: 'Honda', model: 'Accord', price_usd: 18995 } });
    expect(asked).toEqual(expect.arrayContaining(['/marketplace/you/selling', FAKE_PROFILE_PATH, `/marketplace/item/${ID}/`]));
    expect(reports(dir, lines)).toEqual([]);
  });

  it('findListing: one match and no id is a non-definitive PreconditionError (the job stays UNKNOWN), with evidence; no match is still null', async () => {
    const { page, asked } = await open(realSellingPage([ACCORD], { profilePath: null }));
    const { a, dir, lines } = deps('find-no-id');
    const err = await rejection(a.findListing!(pageCtx(page), REF));
    expect(err).toBeInstanceOf(PreconditionError);
    expect((err as Error).message).toBe('STORE_UI_FIND_LISTING_ID_UNAVAILABLE');
    expect(asked.every((p) => p === '/marketplace/you/selling')).toBe(true);
    expect(reports(dir, lines)[0]).toMatchObject({ outcome: 'FIND_LISTING_ID_UNAVAILABLE', profile_lookup: { link_found: false } });
    const { page: other } = await open(realSellingPage([FOCUS]));
    expect(await deps('find-none').a.findListing!(pageCtx(other), REF)).toBeNull();
  });

  it('preflightCreateUi refuses STORE_VEHICLE_ALREADY_ON_SELLING_PAGE before anything is filled, on the real and the old page shape', async () => {
    for (const selling of [realSellingPage([FOCUS, ACCORD]), sellingPage([ACCORD])]) {
      const { page, asked } = await open(selling, profilePage([ACCORD]));
      const { a } = deps('create-listed');
      const err = await rejection(a.preflightCreateUi!(pageCtx(page), pkg()));
      expect(err).toBeInstanceOf(PreconditionError);
      expect((err as Error).message).toBe('STORE_VEHICLE_ALREADY_ON_SELLING_PAGE');
      // Read only: the selling page and nothing else, no panel or dealer page opened.
      expect(asked.length).toBeGreaterThanOrEqual(1);
      expect(asked.every((p) => p === '/marketplace/you/selling')).toBe(true);
      expect(context!.pages()).toHaveLength(1);
      await context!.close();
      context = undefined;
    }
    // Another car on the real page passes this check (it stops later, at the missing Store extension).
    const { page } = await open(realSellingPage([FOCUS]));
    expect(((await rejection(deps('create-other').a.preflightCreateUi!(pageCtx(page), pkg()))) as Error).message).toBe('STORE_EXTENSION_NOT_LOADED');
  });
});

describe("adapterResolver facebookVia 'store-ui'", () => {
  it('needs the pilot account and the extension id', () => {
    expect(() => adapterResolver({ facebookVia: 'store-ui', storeUiExtensionId: EXT_ID })).toThrow("facebookVia 'store-ui' requires pilotFacebookAccountId");
    expect(() => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT })).toThrow("facebookVia 'store-ui' requires storeUiExtensionId");
    expect(() => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: 'bad' })).toThrow('extensionId must be a Chrome extension id');
  });
  it.each([
    [{ storeUiExtensionId: EXT_ID }],
    [{ storeUiDealerOrigins: [DEALER] }],
    [{ storeUiTiming: { uiMs: 1 } }],
    [{ storeUiBgScenePin: 'off' }],
  ])('refuses the storeUi options %j without it', (over) => {
    expect(() => adapterResolver({ facebookVia: 'extension', pilotFacebookAccountId: PILOT, ...over })).toThrow("the storeUi* options require facebookVia 'store-ui'");
    expect(() => adapterResolver(over)).toThrow("the storeUi* options require facebookVia 'store-ui'");
  });
  it('passes the background pin to the Store-UI adapter and refuses one outside the Store list', () => {
    expect(() => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: EXT_ID, storeUiBgScenePin: 'beach' })).toThrow('bgScenePin must be a Store scene id');
    expect(() => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: EXT_ID, storeUiBgScenePin: 'curb' })).not.toThrow();
  });
  it('refuses an unknown mode', () => {
    expect(() => adapterResolver({ facebookVia: 'ui' as never, pilotFacebookAccountId: PILOT })).toThrow(`unknown facebookVia "ui": expected 'off', 'extension' or 'store-ui'`);
  });
  it('defaults to the pilot dealership only', () => {
    expect(STORE_UI_DEFAULT_DEALER_ORIGINS).toEqual(['https://www.pilot-toyota.example']);
    const fb = adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: EXT_ID })('facebook_marketplace');
    expect(() => fb.preflightCreate!(pkg())).toThrow('STORE_SOURCE_NOT_ALLOWED');
    expect(() => fb.preflightCreate!(pkg({ source_url: 'https://www.pilot-toyota.example/used/2021-Honda-Accord.htm' }))).not.toThrow();
  });
  it.each([['direct' as const], ['extension' as const]])('hands out the Store-UI adapter for Facebook with testmarketVia %s, and leaves testmarket alone', (tv) => {
    const resolve = adapterResolver({ testmarketVia: tv, facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: EXT_ID, storeUiDealerOrigins: [DEALER] });
    const fb = resolve('facebook_marketplace');
    expect(fb.requiresScreenInput).toBe(true);
    expect(() => fb.preflightCreate!(pkg())).not.toThrow();
    expect(resolve('testmarket').requiresScreenInput).not.toBe(true);
    expect(resolve('testmarket')).not.toBe(fb);
  });
});

describe('listingMatches with an approved description hash', () => {
  const found = (description: string): FoundListing => ({
    external_listing_id: '1234567890',
    external_url: `${FACEBOOK_BASE_URL}/marketplace/item/1234567890/`,
    status: 'ACTIVE',
    version: null,
    fields: {
      title: '2021 Honda Accord EX',
      year: 2021,
      make: 'Honda',
      model: 'Accord',
      trim: 'EX',
      mileage: 12345,
      price_usd: 18995,
      vin: '1M8GDM9AXKP042788',
      stock_number: 'S1',
      description,
      photo_sha256s: [],
    },
  });
  it('compares the description by the approved hash, not by the dealer text', () => {
    expect(listingMatches(found(DESCRIPTION), pkg())).toEqual({ matches: true, diffs: [] });
    expect(listingMatches(found('the dealer text, not what the Store writes'), pkg())).toEqual({ matches: false, diffs: ['description'] });
  });
  it('normalises line endings and outer whitespace before hashing', () => {
    expect(listingMatches(found(`  ${DESCRIPTION.replace('\n', '\r\n')}\r\n`), pkg())).toEqual({ matches: true, diffs: [] });
  });
  it('falls back to the text when no hash was approved', () => {
    const p = pkg({ expected_description_sha256: undefined });
    expect(listingMatches(found(p.description), p)).toEqual({ matches: true, diffs: [] });
    expect(listingMatches(found(DESCRIPTION), p)).toEqual({ matches: false, diffs: ['description'] });
  });
  it('an unattended package without a hash cannot compare the description (the Store writes it): the other fields decide', () => {
    const p = pkg({ expected_description_sha256: undefined, description_check: DESCRIPTION_CHECK_UNATTENDED });
    expect(listingMatches(found('whatever the Store wrote'), p)).toEqual({ matches: true, diffs: [] });
    expect(listingMatches({ ...found('whatever'), fields: { ...found('x').fields, price_usd: 1 } }, p)).toEqual({ matches: false, diffs: ['price_usd'] });
  });
  it('an unattended package with the typed hash compares by that hash', () => {
    const p = pkg({ expected_description_sha256: SHA, description_check: DESCRIPTION_CHECK_UNATTENDED });
    expect(listingMatches(found(DESCRIPTION), p)).toEqual({ matches: true, diffs: [] });
    expect(listingMatches(found('another text'), p)).toEqual({ matches: false, diffs: ['description'] });
  });
});

describe('expectedBackgroundsSentence (the Store fill report, editPhotos.ts @0d14a5c)', () => {
  it('words one, two and more photos as the Store does', () => {
    expect(expectedBackgroundsSentence(1, 'driveway')).toBe('Backgrounds: the photo got a Driveway background.');
    expect(expectedBackgroundsSentence(2, 'curb')).toBe('Backgrounds: both photos got a Residential street background.');
    expect(expectedBackgroundsSentence(3, 'curb')).toBe('Backgrounds: all 3 photos got a Residential street background.');
    expect(expectedBackgroundsSentence(4, 'blur')).toBe('Backgrounds: all 4 photos got a blurred background.');
  });

  it('has no sentence for an unknown scene or a bad count', () => {
    expect(expectedBackgroundsSentence(1, 'beach')).toBeUndefined();
    expect(expectedBackgroundsSentence(1, 'toString')).toBeUndefined();
    expect(expectedBackgroundsSentence(0, 'curb')).toBeUndefined();
    expect(expectedBackgroundsSentence(1.5, 'curb')).toBeUndefined();
  });
});

describe('picker classifiers', () => {
  const cell = (num: number | null, over: Partial<PickerCell> = {}): PickerCell => ({
    num, off: false, over: false, busy: false, kind: 'plain', hasScene: false, originalPressed: false, note: false, ...over,
  });
  const grid = (...cells: PickerCell[]) => cells;

  it('pickerUnavailable: left-out photos, unreadable numbers, missing or over-limit sealed photos', () => {
    expect(pickerUnavailable(grid(cell(1), cell(2), cell(3)), [1, 3])).toBeUndefined();
    expect(pickerUnavailable(grid(cell(1), cell(2, { off: true }), cell(3)), [1, 3])).toBe('STORE_PICKER_PHOTO_LEFT_OUT');
    // A photo the package leaves out (a duplicate of another) must be exactly the unticked one, and never a sealed one.
    expect(pickerUnavailable(grid(cell(1), cell(2, { off: true }), cell(3)), [1], [2])).toBeUndefined();
    expect(pickerUnavailable(grid(cell(1), cell(2), cell(3)), [1], [2])).toBe('STORE_PICKER_PHOTO_LEFT_OUT');
    expect(pickerUnavailable(grid(cell(1), cell(2, { off: true }), cell(3, { off: true })), [1], [2])).toBe('STORE_PICKER_PHOTO_LEFT_OUT');
    expect(pickerUnavailable(grid(cell(1, { off: true }), cell(2)), [1], [1])).toBe('STORE_PICKER_OMIT_UNAVAILABLE');
    expect(pickerUnavailable(grid(cell(1), cell(2)), [1], [5])).toBe('STORE_PICKER_OMIT_UNAVAILABLE');
    expect(pickerUnavailable(grid(cell(1), cell(null)), [1])).toBe('STORE_PICKER_UNREADABLE');
    expect(pickerUnavailable(grid(cell(1), cell(1)), [1])).toBe('STORE_PICKER_UNREADABLE');
    expect(pickerUnavailable(grid(cell(1), cell(2)), [1, 3])).toBe('STORE_PICKER_INDEX_UNAVAILABLE');
    expect(pickerUnavailable(grid(cell(1), cell(2, { over: true })), [2])).toBe('STORE_PICKER_INDEX_UNAVAILABLE');
  });

  it('pickerSelectionMatches: exactly the sealed photos carry a scene', () => {
    const painted = (n: number) => cell(n, { hasScene: true });
    expect(pickerSelectionMatches(grid(painted(1), cell(2), painted(3)), [1, 3])).toBe(true);
    expect(pickerSelectionMatches(grid(painted(1), painted(2), painted(3)), [1, 3])).toBe(false);
    expect(pickerSelectionMatches(grid(painted(1), cell(2), cell(3)), [1, 3])).toBe(false);
    expect(pickerSelectionMatches(grid(cell(1)), [])).toBe(true);
  });

  it('pickerEditsState: pending while working, ready when made, a code for kept, failed or original', () => {
    const at = (n: number, kind: string, over: Partial<PickerCell> = {}) => cell(n, { hasScene: true, kind, ...over });
    expect(pickerEditsState(grid(at(1, 'to-make'), cell(2), at(3, 'working')), [1, 3])).toBe('pending');
    expect(pickerEditsState(grid(at(1, 'ready'), cell(2), at(3, 'ready', { busy: true })), [1, 3])).toBe('pending');
    expect(pickerEditsState(grid(at(1, 'ready'), cell(2), at(3, 'ready')), [1, 3])).toBe('ready');
    expect(pickerEditsState(grid(at(1, 'ready'), cell(2), at(3, 'kept')), [1, 3])).toBe('STORE_PICKER_EDIT_KEPT');
    expect(pickerEditsState(grid(at(1, 'failed'), cell(2), at(3, 'ready')), [1, 3])).toBe('STORE_PICKER_EDIT_FAILED');
    expect(pickerEditsState(grid(at(1, 'ready', { originalPressed: true }), cell(2), at(3, 'ready')), [1, 3])).toBe('STORE_PICKER_ORIGINAL_ON');
    expect(pickerEditsState(grid(at(1, 'ready'), at(2, 'ready'), at(3, 'ready')), [1, 3])).toBe('STORE_PICKER_SELECTION_MISMATCH');
  });
});

// Task str-3: previewDescription, the owner's look at the Store row's own description and price before approval. A
// scripted fake of the Store's side panel, the dealer page and the browser context (no real browser): every locator is
// keyed by the exact selector chain the operator asks for, every click and every opened page is recorded, and the
// panel's chrome.* answers come from a fake installed only while one of its evaluate() calls runs.
describe('previewDescription: the Store row description and price, no Fill, no Generate, no Facebook', () => {
  const VIN = '1M8GDM9AXKP042788';
  const ROW = `:is(li.row, div.hero-wrap)[data-vin="${VIN}"]`;
  const FILL = `${ROW} [data-action="fill"]`;
  const PANEL_URL = `chrome-extension://${EXT_ID}/src/panel/index.html`;
  type Node = { count?: number; text?: string; value?: string; checked?: boolean; cls?: string };

  class FakePage {
    closed = false;
    gotos: string[] = [];
    constructor(public world: FakeWorld, public href: string, public nodes: Record<string, Node | (() => Node)>, public chrome?: unknown) {}
    url() { return this.href; }
    isClosed() { return this.closed; }
    context() { return this.world; }
    async close() { this.closed = true; }
    async bringToFront() {}
    async waitForLoadState() { this.world.onLoad?.(this); }
    async goto(u: string) {
      this.gotos.push(u);
      this.href = u;
      this.world.onGoto?.(this, u);
    }
    locator(sel: string) { return new FakeLocator(this, sel); }
    node(key: string): Node {
      this.world.queried.push(key);
      const n = this.nodes[key];
      return (typeof n === 'function' ? n() : n) ?? { count: 0 };
    }
    async evaluate(fn: (arg?: unknown) => unknown, arg?: unknown) {
      const g = globalThis as unknown as { chrome?: unknown };
      const saved = g.chrome;
      g.chrome = this.chrome;
      try {
        return await fn(arg);
      } finally {
        g.chrome = saved;
      }
    }
  }
  class FakeLocator {
    constructor(private page: FakePage, readonly key: string) {}
    private n() { return this.page.node(this.key); }
    locator(sel: string) { return new FakeLocator(this.page, `${this.key} >> ${sel}`); }
    filter(o: { has: FakeLocator }) { return new FakeLocator(this.page, `${this.key} :has(${o.has.key})`); }
    first() { return this; }
    async count() { return this.n().count ?? 1; }
    async textContent() { return this.n().text ?? null; }
    async inputValue() { return this.n().value ?? ''; }
    async fill(v: string) { this.page.world.onFill?.(this.key, v); }
    async blur() {}
    async isChecked() { return this.n().checked ?? false; }
    async getAttribute(name: string) { return name === 'class' ? (this.n().cls ?? null) : null; }
    async waitFor() { if ((await this.count()) === 0) throw new Error('timeout'); }
    async click() {
      const e = this.page.world.clickError?.(this.key);
      if (e) throw e;
      this.page.world.clicks.push(this.key);
    }
    async screenshot() { this.page.world.queried.push(`screenshot:${this.key}`); return Buffer.from('png'); }
  }
  /** Just enough of an event emitter for the console and serviceworker listeners (task str-5). */
  class FakeEmitter {
    listeners = new Map<string, ((...a: unknown[]) => void)[]>();
    on(e: string, l: (...a: unknown[]) => void) { this.listeners.set(e, [...(this.listeners.get(e) ?? []), l]); return this; }
    off(e: string, l: (...a: unknown[]) => void) { this.listeners.set(e, (this.listeners.get(e) ?? []).filter((x) => x !== l)); return this; }
    emit(e: string, ...a: unknown[]) { for (const l of [...(this.listeners.get(e) ?? [])]) l(...a); }
    listening() { return [...this.listeners.values()].reduce((n, ls) => n + ls.length, 0); }
  }
  class FakeWorker extends FakeEmitter {
    constructor(public href: string) { super(); }
    url() { return this.href; }
  }
  class FakeWorld extends FakeEmitter {
    pagesList: FakePage[] = [];
    created: FakePage[] = [];
    clicks: string[] = [];
    queried: string[] = [];
    workers: FakeWorker[] = [new FakeWorker(`chrome-extension://${EXT_ID}/background.js`)];
    onGoto?: (p: FakePage, u: string) => void;
    onLoad?: (p: FakePage) => void;
    /** #374: an error a click on this locator key throws instead of clicking (a Playwright TimeoutError, live). */
    clickError?: (key: string) => Error | undefined;
    /** #374: a text typed into an input of the fake, by its locator key. */
    onFill?: (key: string, value: string) => void;
    /** Task str-6: a CDP session for a page; without it (every other test) the fake has no CDP. */
    cdpFor?: (p: FakePage) => unknown;
    pages() { return this.pagesList; }
    serviceWorkers() { return this.workers; }
    async newPage() {
      const p = new FakePage(this, 'about:blank', {});
      this.pagesList.push(p);
      this.created.push(p);
      return p;
    }
    async newCDPSession(p: FakePage) {
      if (this.cdpFor) return this.cdpFor(p);
      throw new Error('no CDP in the fake');
    }
    async waitForEvent() { throw new Error('no events in the fake'); }
  }

  /** A licensed panel, picker off, background off, the dealer site already granted and its script registered. */
  /**
   * copy (task str-11): the row's copy box by read number (0 = the first read of p.copy-text), as the Store renders it:
   * 'Standard text' until its describe call saves the per-car text, then 'Written for this car'. The tag read after a
   * text read shows the same state.
   */
  type Copy = { text: string; tag: string };
  /**
   * #446: grants (the optional host grants, default only the dealer site), licence (the stored licence's site list; none
   * stored when absent) and enableButton (the panel shows the site's Enable button).
   */
  function world(over: {
    row?: Partial<Record<'text' | 'tag' | 'price', string>>;
    textAfterPolls?: number;
    copy?: (read: number) => Copy;
    send?: 'ok' | 'err';
    panelOpen?: boolean;
    grants?: string[];
    licence?: { origin: string; platform: string }[];
    enableButton?: boolean;
  } = {}) {
    const w = new FakeWorld();
    const granted = new Set(over.grants ?? [`${DEALER}/*`]);
    const chrome = {
      runtime: { getManifest: () => ({ host_permissions: [], content_scripts: [] }) },
      permissions: { contains: async (q: { origins: string[] }) => q.origins.every((o) => granted.has(o)), getAll: async () => ({ origins: [...granted] }) },
      storage: { local: { get: async (k: string) => (k === 'license' && over.licence ? { license: { key: 'DRD-7Q4K', ok: true, checkedAt: Date.now(), sites: over.licence } } : {}) } },
      scripting: { getRegisteredContentScripts: async () => [{ id: `dealer:${DEALER}` }] },
      windows: { getCurrent: async () => { throw new Error('no window in the fake'); } },
      sidePanel: { open: async () => undefined },
    };
    let textPolls = 0;
    const rowText = over.row?.text ?? DESCRIPTION;
    let shown: Copy = { text: '', tag: over.row?.tag ?? 'Written for this car' };
    const row = `${ROW} :has([data-action="fill"])`;
    const panelNodes: Record<string, Node | (() => Node)> = {
      '.license-footer': { count: 1 },
      'input[type=checkbox][data-setting="pickPhotos"]': { count: 1, checked: false },
      'select[data-setting="bgScene"]': { count: 1, value: 'off' },
      [`li.row--posted[data-vin="${VIN}"]`]: { count: 0 },
      [FILL]: { count: 1 },
      [row]: { count: 1 },
      [`${row} >> p.copy-text`]: () => {
        const read = textPolls++;
        shown = over.copy ? over.copy(read) : { text: read < (over.textAfterPolls ?? 0) ? '' : rowText, tag: over.row?.tag ?? 'Written for this car' };
        return { count: 1, text: shown.text };
      },
      [`${row} >> span.copy-tag`]: () => ({ count: 1, text: ` ${shown.tag} ` }),
      [`${row} >> input[data-field="manualPrice"]`]: { count: 1, value: over.row?.price ?? '$18,995' },
      ...(over.enableButton ? { [`[data-action="enable-site"][data-origin="${DEALER}"]`]: { count: 1 } } : {}),
    };
    const panel = new FakePage(w, PANEL_URL, panelNodes, chrome);
    const page = new FakePage(w, 'about:blank', {});
    w.pagesList.push(page);
    if (over.panelOpen !== false) w.pagesList.push(panel);
    w.onGoto = (p, u) => {
      if (u.startsWith(DEALER)) p.nodes = { 'button.dreidas-vdp-btn': { count: 1, cls: `dreidas-vdp-btn dreidas-${over.send ?? 'ok'}` } };
      if (u === PANEL_URL) p.chrome = chrome;
    };
    const context = { page, account: account(), photoBytes: async () => { throw new Error('no photos'); } } as unknown as AdapterContext;
    return { w, panel, context };
  }
  const fast = { timing: { serviceWorkerMs: 50, panelMs: 200, uiMs: 200, sendMs: 200, grantMs: 200, describeMs: 200, pollMs: 1 } };
  const STANDARD = 'Standard text the Store wrote.';
  const WRITTEN = 'Written for this car.\nThe 2019 Toyota RAV4 the Store describes for this one car.';
  const noSha = () => pkg({ expected_description_sha256: undefined });
  const preview = (a: ReturnType<typeof adapter>, c: AdapterContext, p: ListingPackage) => a.previewDescription(c, SCREEN, p);
  const refusal = async (p: Promise<unknown>) => {
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(PreconditionError);
    return (err as Error).message;
  };
  /** Nothing but Send to Market Lister was clicked, and nothing but the dealer page was opened. */
  const expectOnlySend = (w: FakeWorld) => {
    expect(w.clicks).toEqual(['button.dreidas-vdp-btn']);
    expect(w.created.flatMap((p) => p.gotos)).toEqual([`${DEALER}/used/x.htm`]);
    expect(w.queried.some((k) => /picker|generate|fill-report/i.test(k))).toBe(false);
    expect(w.pagesList.some((p) => p.url().startsWith(FACEBOOK_BASE_URL))).toBe(false);
  };

  it('returns the row text, its sha256, its tag and the price for a package with no approved description hash', async () => {
    const { w, context } = world({ textAfterPolls: 3 });
    const r = await preview(adapter(fast), context, noSha());
    expect(r).toEqual({
      vin: VIN,
      kind: 'Written for this car',
      description: { text: DESCRIPTION, sha256: SHA, length: DESCRIPTION.length, tag: 'Written for this car' },
      texts: { standard: null, written: { tag: 'Written for this car', text: DESCRIPTION, length: DESCRIPTION.length } },
      waited_ms: expect.any(Number),
      price: { shown: '$18,995', usd: 18995 },
    });
    expectOnlySend(w);
    expect(w.created.every((p) => p.isClosed())).toBe(true);
  });

  it('shows the text whatever hash the package carries: an approved hash of other text is not a refusal here', async () => {
    const { w, context } = world({ row: { text: WRITTEN, tag: 'Written for this car', price: '17,500' } });
    const r = await preview(adapter(fast), context, pkg({ expected_description_sha256: descriptionSha256('another text') }));
    expect(r.kind).toBe('Written for this car');
    expect(r.description).toEqual({ text: WRITTEN, sha256: descriptionSha256(WRITTEN), length: WRITTEN.length, tag: 'Written for this car' });
    expect(r.price).toEqual({ shown: '17,500', usd: 17500 });
    expectOnlySend(w);
  });

  // Task str-11, live finding 2026-11-20: the row showed 'Standard text' right after Send, the owner approved its sha,
  // and at Fill the Store typed its 'Written for this car' text instead (its describe call had answered meanwhile), so
  // the form check refused. The preview now waits, bounded, for the text Fill will type.
  it('waits for a row that starts with Standard text and switches to Written for this car, and reports the written one', async () => {
    const { w, context } = world({ copy: (read) => (read < 5 ? { text: STANDARD, tag: 'Standard text' } : { text: WRITTEN, tag: 'Written for this car' }) });
    const r = await preview(adapter({ timing: { ...fast.timing, describeMs: 5_000 } }), context, noSha());
    expect(r.kind).toBe('Written for this car');
    expect(r.description).toEqual({ text: WRITTEN, sha256: descriptionSha256(WRITTEN), length: WRITTEN.length, tag: 'Written for this car' });
    expect(r.description?.sha256).not.toBe(descriptionSha256(STANDARD));
    expect(r.texts).toEqual({
      standard: { tag: 'Standard text', text: STANDARD, length: STANDARD.length },
      written: { tag: 'Written for this car', text: WRITTEN, length: WRITTEN.length },
    });
    expectOnlySend(w);
    expect(w.created.every((p) => p.isClosed())).toBe(true);
  });

  it('a row still on Standard text at the bound is undetermined: the text is shown, no sha256 is given', async () => {
    const { w, context } = world({ copy: () => ({ text: STANDARD, tag: 'Standard text' }) });
    const started = Date.now();
    const r = await preview(adapter({ timing: { ...fast.timing, describeMs: 300 } }), context, noSha());
    const took = Date.now() - started;
    expect(r.kind).toBe('undetermined');
    expect(r.description).toBeNull();
    expect(r.texts).toEqual({ standard: { tag: 'Standard text', text: STANDARD, length: STANDARD.length }, written: null });
    expect(JSON.stringify(r)).not.toContain(descriptionSha256(STANDARD));
    expect(JSON.stringify(r)).not.toMatch(/sha256/);
    // The bound is honoured: it waited at least describeMs, then answered instead of hanging.
    expect(r.waited_ms).toBeGreaterThanOrEqual(300);
    expect(took).toBeLessThan(5_000);
    expect(r.price).toEqual({ shown: '$18,995', usd: 18995 });
    expectOnlySend(w);
    expect(w.created.every((p) => p.isClosed())).toBe(true);
  });

  it('a row that keeps switching between the two texts is undetermined and reports both texts, no sha256', async () => {
    const { w, context } = world({ copy: (read) => (read % 2 === 0 ? { text: STANDARD, tag: 'Standard text' } : { text: WRITTEN, tag: 'Written for this car' }) });
    const r = await preview(adapter({ timing: { ...fast.timing, describeMs: 200 } }), context, noSha());
    expect(r.kind).toBe('undetermined');
    expect(r.description).toBeNull();
    expect(r.texts).toEqual({
      standard: { tag: 'Standard text', text: STANDARD, length: STANDARD.length },
      written: { tag: 'Written for this car', text: WRITTEN, length: WRITTEN.length },
    });
    expect(JSON.stringify(r)).not.toMatch(/sha256/);
    expectOnlySend(w);
  });

  it('a written text that changes is not reported until it holds still', async () => {
    const draft = 'Written for this car, an earlier draft.';
    const { context } = world({ copy: (read) => ({ text: read < 4 && read % 2 === 0 ? draft : WRITTEN, tag: 'Written for this car' }) });
    const r = await preview(adapter({ timing: { ...fast.timing, describeMs: 5_000 } }), context, noSha());
    expect(r.kind).toBe('Written for this car');
    expect(r.description?.sha256).toBe(descriptionSha256(WRITTEN));
  });

  it('by default waits longer than the Store takes to write the text: its describe call (30 s) plus its own wait at Fill (4 s)', () => {
    expect(DEFAULT_STORE_UI_TIMING.describeMs).toBeGreaterThanOrEqual(34_000);
    expect(DEFAULT_STORE_UI_TIMING.describeMs).toBeLessThanOrEqual(120_000);
  });

  it('never clicks Fill on Facebook, even when the row offers it', async () => {
    const { w, context } = world();
    await preview(adapter(fast), context, noSha());
    expect(w.queried).toContain(FILL);
    expect(w.clicks).not.toContain(FILL);
  });

  it('refuses an account outside the pilot list before it touches the page', async () => {
    expect(await refusal(preview(adapter(fast), ctx('acc_other'), noSha()))).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
  });

  it.each([
    ['another dealer', 'https://www.pilot-toyota.example/used/x.htm', 'STORE_SOURCE_NOT_ALLOWED'],
    ['an http source', 'http://www.fixture-dealer.test/used/x.htm', 'STORE_SOURCE_NOT_ALLOWED'],
    ['no source page', undefined, 'STORE_SOURCE_URL_MISSING'],
  ])('refuses %s before it touches the page', async (_name, source_url, code) => {
    expect(await refusal(preview(adapter(fast), ctx(), pkg({ expected_description_sha256: undefined, source_url })))).toBe(code);
  });

  it('keeps the other package checks: an invalid VIN or price is refused before the page', async () => {
    expect(await refusal(preview(adapter(fast), ctx(), pkg({ expected_description_sha256: undefined, vin: 'x' })))).toBe('STORE_VIN_INVALID');
    expect(await refusal(preview(adapter(fast), ctx(), pkg({ expected_description_sha256: undefined, price_usd: 0 })))).toBe('STORE_PRICE_INVALID');
  });

  it('refuses a vehicle the panel already shows as posted, before Send', async () => {
    const { w, panel, context } = world();
    panel.nodes[`li.row--posted[data-vin="${VIN}"]`] = { count: 1 };
    expect(await refusal(preview(adapter(fast), context, noSha()))).toBe('STORE_ROW_ALREADY_POSTED');
    expect(w.clicks).toEqual([]);
  });

  it('closes the dealer page when Send fails', async () => {
    const { w, context } = world({ send: 'err' });
    expect(await refusal(preview(adapter(fast), context, noSha()))).toBe('STORE_SEND_FAILED');
    expect(w.created).toHaveLength(1);
    expect(w.created.every((p) => p.isClosed())).toBe(true);
  });

  it('closes the page it opened to reach the panel when the panel cannot open', async () => {
    const { w, context } = world({ panelOpen: false });
    expect(await refusal(preview(adapter(fast), context, noSha()))).toBe('STORE_PANEL_NOT_OPENED');
    expect(w.created).toHaveLength(1);
    expect(w.created.every((p) => p.isClosed())).toBe(true);
    expect(w.clicks).toEqual([]);
  });

  it('refuses a description that stays empty, and closes every page it opened', async () => {
    const { w, context } = world({ textAfterPolls: Number.MAX_SAFE_INTEGER });
    expect(await refusal(preview(adapter(fast), context, noSha()))).toBe('STORE_PREVIEW_DESCRIPTION_EMPTY');
    expect(w.created.every((p) => p.isClosed())).toBe(true);
    expectOnlySend(w);
  });

  it('refuses two rows with a fill button for the same car', async () => {
    const { panel, context } = world();
    panel.nodes[FILL] = { count: 2 };
    expect(await refusal(preview(adapter(fast), context, noSha()))).toBe('STORE_ROW_AMBIGUOUS');
  });

  // fix-unattended-store-description-sha (D47): an UNATTENDED create reads the row's written text before Fill, guards it,
  // and makes the form check compare the typed text with it. This fake stops after Fill (no Facebook tab opens).
  describe('createListing, unattended (no approved hash): the Store text is read and guarded before Fill', () => {
    const OURS = 'Written for this car.\nThis 2021 Honda Accord EX is ready for its next owner.';
    const unattended = (over: Partial<ListingPackage> = {}) => pkg({ expected_description_sha256: undefined, description_check: DESCRIPTION_CHECK_UNATTENDED, ...over });
    const run = async (w: ReturnType<typeof world>, p: ListingPackage, t = fast.timing) => {
      const c = { ...w.context, screen: { screen: SCREEN, scope: createAttemptScope('job_u1', 1) } } as AdapterContext;
      return definiteFailure(adapter({ timing: t }).createListing(c, p));
    };
    it('with a written text naming this car, clicks Fill (the fake opens no tab, so it stops there)', async () => {
      const w = world({ row: { text: OURS, tag: 'Written for this car' } });
      const err = await run(w, unattended());
      expect(err.reason).toBe('STORE_FILL_TAB_NOT_OPENED');
      expect(w.w.clicks).toContain(FILL);
    });
    it('waits, bounded, for the written text that holds still before Fill', async () => {
      const w = world({ copy: (read) => (read < 4 ? { text: STANDARD, tag: 'Standard text' } : { text: OURS, tag: 'Written for this car' }) });
      const err = await run(w, unattended(), { ...fast.timing, describeMs: 5_000 });
      expect(err.reason).toBe('STORE_FILL_TAB_NOT_OPENED');
      expect(w.w.clicks).toContain(FILL);
    });
    it.each([
      ['a row that stays on Standard text', { copy: () => ({ text: `${STANDARD} 2021 Honda Accord`, tag: 'Standard text' }) }, 'STORE_UNATTENDED_DESCRIPTION_NOT_WRITTEN'],
      ['a row that stays empty', { textAfterPolls: Number.MAX_SAFE_INTEGER }, 'STORE_UNATTENDED_DESCRIPTION_NOT_WRITTEN'],
      ['a written text for another car', { row: { text: WRITTEN, tag: 'Written for this car' } }, 'STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE'],
      ['a written text over the limit', { row: { text: `${OURS} ${'x'.repeat(MARKETPLACE_DESCRIPTION_MAX)}`, tag: 'Written for this car' } }, 'STORE_UNATTENDED_DESCRIPTION_TOO_LONG'],
    ])('ends definite before Fill for %s, with its named reason', async (_name, over, reason) => {
      const w = world(over as Parameters<typeof world>[0]);
      const err = await run(w, unattended());
      expect(err.reason).toBe(reason);
      expect(w.w.clicks).not.toContain(FILL);
      expect(w.w.created.every((p) => p.isClosed())).toBe(true);
    });
    it('#374: a click that times out stops definite before Publish, naming its step, with a 0600 report on the box', async () => {
      const w = world({ row: { text: OURS, tag: 'Written for this car' } });
      w.w.clickError = (key) => {
        if (key !== FILL) return undefined;
        const e = new Error(`locator.click: Timeout 200ms exceeded.\nCall log:\n  - waiting for locator('${FILL}')\n  - <div class="toast">acc_handle_x</div> intercepts pointer events`);
        e.name = 'TimeoutError';
        return e;
      };
      const dir = mkdtempSync(path.join(tmpdir(), 'dreidas-374-create-error-'));
      try {
        const lines: string[] = [];
        const c = { ...w.context, screen: { screen: SCREEN, scope: createAttemptScope('job_t1', 1) } } as AdapterContext;
        (c as unknown as { account: { expected_handle: string } }).account.expected_handle = 'acc_handle_x';
        const err = await definiteFailure(adapter({ timing: fast.timing, evidenceDir: dir, logger: createLogger({}, (l) => lines.push(l)) }).createListing(c, unattended()));
        expect(err.reason).toBe('STORE_UI_ERROR_BEFORE_PUBLISH');
        expect(err.detail).toBe('TimeoutError@fill-click');
        const [folder] = readdirSync(dir);
        expect(folder).toMatch(/^create-error-/);
        const report = JSON.parse(readFileSync(path.join(dir, folder!, 'report.json'), 'utf8'));
        expect(report).toMatchObject({ kind: 'store_create_error_before_publish', step: 'fill-click', error: 'TimeoutError', message: 'locator.click: Timeout 200ms exceeded.' });
        expect(report.call_log).toHaveLength(2);
        expect(JSON.stringify(report)).not.toContain('acc_handle_x');
        expect(lines.some((l) => l.includes('store create stopped before Publish; evidence written') && l.includes('"step":"fill-click"'))).toBe(true);
        expect(lines.join('\n')).not.toContain('intercepts');
        expect(w.w.created.every((p) => p.isClosed())).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    describe('#374, D79: the approved price goes into the Store row before Fill (the Store prices a used car without the documentary fee)', () => {
      const PRICE = `${ROW} :has([data-action="fill"]) >> input[data-field="manualPrice"]`;
      /** The row's price box as the Store has it: typing saves manualPrice in the queue entry ('lost': the save never lands). */
      function priced(start: string, save: 'ok' | 'lost' = 'ok', site = Number(start.replace(/\D/g, '')) || undefined) {
        const w = world({ row: { text: OURS, tag: 'Written for this car', price: start } });
        const typed: string[] = [];
        const shown = Number(start.replace(/\D/g, '')) || undefined;
        const entry: { vehicle: { vin: string; price?: number | undefined }; manualPrice?: number | undefined } = { vehicle: { vin: VIN, price: site }, ...(shown !== site ? { manualPrice: shown } : {}) };
        w.panel.nodes[PRICE] = () => ({ count: 1, value: typed.at(-1) ?? start });
        w.w.onFill = (key, v) => {
          expect(key).toBe(PRICE);
          typed.push(v);
          if (save === 'ok') entry.manualPrice = Number(v);
        };
        (w.panel.chrome as { storage?: unknown }).storage = { local: { get: async (k: string) => (k === 'vehicleQueue' ? { vehicleQueue: { [VIN]: entry } } : {}) } };
        return { w, typed };
      }
      const approved = (price_usd: number) => unattended({ price_usd });

      it('types the approved price when the row is lower by a fee, before Fill', async () => {
        const { w, typed } = priced('18,770');
        expect((await run(w, approved(18_995))).reason).toBe('STORE_FILL_TAB_NOT_OPENED');
        expect(typed).toEqual(['18995']);
        expect(w.w.clicks).toContain(FILL);
      });
      it.each([
        ['the same price', '18,995'],
        ['a higher price on the website than approved', '19,220'],
        ['a price lower by more than a fee', '17,995'],
        ['no price at all', ''],
      ])('types nothing for %s: the form check before Publish decides', async (_name, start) => {
        const { w, typed } = priced(start);
        expect((await run(w, approved(18_995))).reason).toBe('STORE_FILL_TAB_NOT_OPENED');
        expect(typed).toEqual([]);
      });
      it('a price left in the box by an earlier stopped create: the approved price replaces it after a price change', async () => {
        const dropped = priced('18,995', 'ok', 17_000);
        expect((await run(dropped.w, approved(17_225))).reason).toBe('STORE_FILL_TAB_NOT_OPENED');
        expect(dropped.typed).toEqual(['17225']);
        const raised = priced('18,995', 'ok', 20_000);
        await run(raised.w, approved(20_225));
        expect(raised.typed).toEqual(['20225']);
      });
      it('a leftover price never hides a price the website changed since the approval: the website price goes back in and the form check refuses it', async () => {
        const { w, typed } = priced('18,995', 'ok', 17_000);
        expect((await run(w, approved(18_995))).reason).toBe('STORE_FILL_TAB_NOT_OPENED');
        expect(typed).toEqual(['17000']);
      });
      it('stops before Fill when the Store did not save the price', async () => {
        const { w, typed } = priced('18,770', 'lost');
        expect((await run(w, approved(18_995))).reason).toBe('STORE_PRICE_NOT_SET');
        expect(typed).toEqual(['18995']);
        expect(w.w.clicks).not.toContain(FILL);
      });
    });
    it('a supervised create (approved hash) does not read the row text: Fill as before', async () => {
      const w = world({ row: { text: 'any text at all', tag: 'Standard text' } });
      const err = await run(w, pkg());
      expect(err.reason).toBe('STORE_FILL_TAB_NOT_OPENED');
      expect(w.w.clicks).toContain(FILL);
      expect(w.w.queried.some((k) => k.endsWith('p.copy-text'))).toBe(false);
    });
    it('a supervised create without a hash still refuses before anything is clicked', async () => {
      const w = world({ row: { text: OURS, tag: 'Written for this car' } });
      const err = await run(w, pkg({ expected_description_sha256: undefined }));
      expect(err.reason).toBe('STORE_DESCRIPTION_SHA_MISSING');
      expect(w.w.clicks).toEqual([]);
    });
  });

  // #446, live 2026-12-11 on the owner's account (Toyota of Westfield, a DealerInspire site): the Store's Enable asks for
  // the site AND its platform's photo host (Store 1.3.0 enablePatterns: the site plus PLATFORM_HOSTS[platform]), so the
  // box saw two optional grants and refused every create STORE_UNEXPECTED_HOST_GRANTS. The photo hosts the Store asks
  // for beside this site, by the platform its licence gives the site, are accepted; any other grant is still refused.
  describe("#446: the photo host the Store asks for beside a dealer site is the site's own grant", () => {
    const CARSCOMMERCE = 'https://vehicle-images.carscommerce.inc/*';
    const FACEBOOK_GRANT = `${FACEBOOK_BASE_URL}/*`;
    const INSPIRE = [{ origin: DEALER, platform: 'dealerinspire' }];
    const OURS = 'Written for this car.\nThis 2021 Honda Accord EX is ready for its next owner.';

    it('the patterns the Store asks for, by the platform of the site', () => {
      expect(storeSitePatterns(DEALER, 'dealerinspire')).toEqual([`${DEALER}/*`, CARSCOMMERCE]);
      expect(storeSitePatterns(DEALER, 'dealeralchemist')).toEqual([`${DEALER}/*`, 'https://assets.cai-media-management.com/*']);
      expect(storeSitePatterns(DEALER, 'dealereprocess')).toEqual([`${DEALER}/*`, 'https://cloudflareimages.dealereprocess.com/*']);
      for (const p of ['dealercom', 'unknown', '', '__proto__', 'toString', 'constructor', null]) expect(storeSitePatterns(DEALER, p)).toEqual([`${DEALER}/*`]);
    });

    it("the table is the pinned Store 1.3.0's own PLATFORM_HOSTS, read from the vendored bundle", () => {
      // Only the platform table is taken out of the bundle (it also embeds a key that is never printed).
      const bundle = readFileSync(path.join(import.meta.dirname, 'fixtures/extensions/market-lister-store-1.3.0/assets/queue-BR0zyXVZ.js'), 'utf8');
      const table = /\{(dealerinspire:\[[\w$,]*\](?:,\w+:\[[\w$,]*\])*)\}/.exec(bundle);
      expect(table).not.toBeNull();
      const constant = (name: string) => new RegExp(`[,\\s]${name.replace(/\$/g, '\\$')}=\`(https://[a-z0-9.-]+)\``).exec(bundle)?.[1];
      const pinned = Object.fromEntries(
        [...table![1].matchAll(/(\w+):\[([\w$,]*)\]/g)].map(([, platform, names]) => [platform, names.split(',').filter(Boolean).map(constant)]),
      );
      expect(pinned).toEqual(STORE_PLATFORM_PHOTO_HOSTS);
    });

    it('a DealerInspire site with its photo host granted goes on: the preview reads the row', async () => {
      const { w, context } = world({ grants: [`${DEALER}/*`, CARSCOMMERCE], licence: INSPIRE });
      const r = await preview(adapter(fast), context, noSha());
      expect(r.vin).toBe(VIN);
      expectOnlySend(w);
    });

    it('a DealerInspire site with its photo host granted goes on: an unattended create reaches Fill', async () => {
      const w = world({ grants: [CARSCOMMERCE, `${DEALER}/*`], licence: INSPIRE, row: { text: OURS, tag: 'Written for this car' } });
      const c = { ...w.context, screen: { screen: SCREEN, scope: createAttemptScope('job_446', 1) } } as AdapterContext;
      const err = await definiteFailure(adapter(fast).createListing(c, pkg({ expected_description_sha256: undefined, description_check: DESCRIPTION_CHECK_UNATTENDED })));
      expect(err.reason).toBe('STORE_FILL_TAB_NOT_OPENED');
      expect(w.w.clicks).toContain(FILL);
    });

    it.each([
      ['a Facebook grant beside the site and its photo host', [`${DEALER}/*`, CARSCOMMERCE, FACEBOOK_GRANT], INSPIRE],
      ['another dealer site beside them', [`${DEALER}/*`, CARSCOMMERCE, 'https://www.other-dealer.test/*'], INSPIRE],
      ["a photo host of another platform (Dealer Alchemist's for a DealerInspire site)", [`${DEALER}/*`, 'https://assets.cai-media-management.com/*'], INSPIRE],
      ['a photo host for a Dealer.com site (the Store asks for none)', [`${DEALER}/*`, CARSCOMMERCE], [{ origin: DEALER, platform: 'dealercom' }]],
      ['a photo host when the licence names another site only', [`${DEALER}/*`, CARSCOMMERCE], [{ origin: 'https://www.other-dealer.test', platform: 'dealerinspire' }]],
      ['a photo host when no licence is stored', [`${DEALER}/*`, CARSCOMMERCE], undefined],
    ])('still refuses %s, before anything is clicked', async (_name, grants, licence) => {
      const { w, context } = world({ grants, licence });
      expect(await refusal(preview(adapter(fast), context, noSha()))).toBe('STORE_UNEXPECTED_HOST_GRANTS');
      expect(w.clicks).toEqual([]);
    });

    it('a DealerInspire site granted without its photo host is asked for again through the Store (both together)', async () => {
      const { w, context } = world({ grants: [`${DEALER}/*`], licence: INSPIRE, enableButton: true });
      let asked = 0;
      const a = adapter({ ...fast, connectScreen: async () => { asked += 1; throw new Error('no screen in the fake'); } });
      expect(await refusal(preview(a, context, noSha()))).toBe('SCREEN_CONNECT_FAILED');
      expect(asked).toBe(1);
      expect(w.queried).toContain(`[data-action="enable-site"][data-origin="${DEALER}"]`);
    });
  });

  // Task str-4: the bridge build 1.4.3 (same extension id) left https://www.facebook.com/* granted; the Store 1.3.0
  // never asks for it, so ensureSiteGrant refuses STORE_UNEXPECTED_HOST_GRANTS. revokeExtraGrants removes exactly the
  // optional grants the manifest does not declare, inside the Store's panel, and opens nothing else.
  describe('revokeExtraGrants: removes the optional host grants the Store manifest does not declare', () => {
    const DECLARED_HOSTS = ['https://pictures.dealer.com/*', 'https://abc.supabase.co/*'];
    const DECLARED_SCRIPT = 'https://www.facebook.com/marketplace/create/*';
    const LEFTOVER = 'https://www.facebook.com/*';

    function grantsWorld(over: { extra?: string[]; stuck?: string[]; throws?: string[]; panelOpen?: boolean } = {}) {
      const w = new FakeWorld();
      const granted = new Set([...DECLARED_HOSTS, DECLARED_SCRIPT, ...(over.extra ?? [LEFTOVER, `${DEALER}/*`])]);
      const removeCalls: string[][] = [];
      const chrome = {
        runtime: { getManifest: () => ({ host_permissions: DECLARED_HOSTS, content_scripts: [{ matches: [DECLARED_SCRIPT] }], optional_host_permissions: ['https://*/*'] }) },
        permissions: {
          contains: async (q: { origins: string[] }) => q.origins.every((o) => granted.has(o)),
          getAll: async () => ({ origins: [...granted] }),
          remove: async (q: { origins: string[] }) => {
            removeCalls.push([...q.origins]);
            if (q.origins.some((o) => (over.throws ?? []).includes(o))) throw new Error('You cannot remove required permissions.');
            if (q.origins.some((o) => (over.stuck ?? []).includes(o))) return false;
            for (const o of q.origins) granted.delete(o);
            return true;
          },
        },
        scripting: { getRegisteredContentScripts: async () => [] },
        windows: { getCurrent: async () => { throw new Error('no window in the fake'); } },
        sidePanel: { open: async () => undefined },
      };
      const panel = new FakePage(w, PANEL_URL, {}, chrome);
      const page = new FakePage(w, 'about:blank', {});
      w.pagesList.push(page);
      if (over.panelOpen !== false) w.pagesList.push(panel);
      w.onGoto = (p, u) => {
        if (u === PANEL_URL) p.chrome = chrome;
      };
      const context = { page, account: account(), photoBytes: async () => { throw new Error('no photos'); } } as unknown as AdapterContext;
      return { w, panel, page, context, granted, removeCalls };
    }
    /** No click, no navigation of any page, no Facebook or dealer page, nothing queried in the panel's UI. */
    const expectNothingElse = (w: FakeWorld, page: FakePage) => {
      expect(w.clicks).toEqual([]);
      expect(w.queried).toEqual([]);
      expect(page.gotos).toEqual([]);
      expect(w.created.flatMap((p) => p.gotos).filter((u) => u !== PANEL_URL)).toEqual([]);
      expect(w.pagesList.some((p) => p.url().startsWith(FACEBOOK_BASE_URL) || p.url().startsWith(DEALER))).toBe(false);
    };

    it('removes exactly the undeclared origins, one at a time, and reports them', async () => {
      const { w, page, context, granted, removeCalls } = grantsWorld();
      const r = await adapter(fast).revokeExtraGrants(context);
      expect(r).toEqual({ removed: [`${DEALER}/*`, LEFTOVER].sort(), remaining: [] });
      expect(removeCalls).toEqual([[`${DEALER}/*`], [LEFTOVER]].sort());
      expect([...granted].sort()).toEqual([...DECLARED_HOSTS, DECLARED_SCRIPT].sort());
      expectNothingElse(w, page);
      expect(w.created.every((p) => p.isClosed())).toBe(true);
    });

    it('leaves the declared hosts and content-script matches alone, and removes nothing when nothing is extra', async () => {
      const { w, page, context, granted, removeCalls } = grantsWorld({ extra: [] });
      expect(await adapter(fast).revokeExtraGrants(context)).toEqual({ removed: [], remaining: [] });
      expect(removeCalls).toEqual([]);
      expect([...granted].sort()).toEqual([...DECLARED_HOSTS, DECLARED_SCRIPT].sort());
      expectNothingElse(w, page);
    });

    it('fails STORE_EXTRA_GRANTS_REMAIN when a remove does not take, after trying every extra origin', async () => {
      const { context, granted, removeCalls } = grantsWorld({ stuck: [LEFTOVER] });
      expect(await refusal(adapter(fast).revokeExtraGrants(context))).toBe('STORE_EXTRA_GRANTS_REMAIN');
      expect(removeCalls).toHaveLength(2);
      expect(granted.has(LEFTOVER)).toBe(true);
      expect(granted.has(`${DEALER}/*`)).toBe(false);
    });

    it('fails STORE_EXTRA_GRANTS_REMAIN when Chrome throws on a remove', async () => {
      const { context, granted } = grantsWorld({ throws: [LEFTOVER] });
      expect(await refusal(adapter(fast).revokeExtraGrants(context))).toBe('STORE_EXTRA_GRANTS_REMAIN');
      expect(granted.has(LEFTOVER)).toBe(true);
    });

    it('refuses an account outside the pilot list before it touches the page', async () => {
      expect(await refusal(adapter(fast).revokeExtraGrants(ctx('acc_other')))).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
    });

    it('closes the page it opened to reach the panel when the panel cannot open, and removes nothing', async () => {
      const { w, context, removeCalls } = grantsWorld({ panelOpen: false });
      expect(await refusal(adapter(fast).revokeExtraGrants(context))).toBe('STORE_PANEL_NOT_OPENED');
      expect(w.created).toHaveLength(1);
      expect(w.created.every((p) => p.isClosed())).toBe(true);
      expect(removeCalls).toEqual([]);
      expect(w.clicks).toEqual([]);
    });
  });

  // Task str-5: on the G10 the Store granted the dealer site but never registered 'dealer:<origin>'
  // (STORE_SITE_SCRIPT_MISSING). diagnoseStore is a read-only look: the licence summary without the key or any personal
  // field, the granted origins, the registered content scripts, and the Store's own '[market-lister]' console lines.
  describe('diagnoseStore: a read-only report of the licence summary, grants, registered scripts and console lines', () => {
    const KEY = 'DRD-7Q4K';
    const REP = 'Founder B Rep';
    const EMAIL = 'founder-b.rep@dealer-example.com';
    const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
    const TOYOTA = 'https://www.pilot-toyota.example';
    const DECLARED_HOSTS = ['https://pictures.dealer.com/*'];
    const NOW = Date.now();
    const SCRIPT = { id: `dealer:${DEALER}`, matches: [`${DEALER}/*`], js: ['src/content/dealer/dealer.js'], runAt: 'document_idle' };
    const msg = (text: string, from: { page?: FakePage; worker?: FakeWorker } = {}) => ({ text: () => text, page: () => from.page ?? null, worker: () => from.worker ?? null });

    function diagWorld(over: { licence?: unknown; panelOpen?: boolean; storageThrows?: boolean; noise?: (w: FakeWorld, panel: FakePage) => void } = {}) {
      const w = new FakeWorld();
      const writes: string[] = [];
      const licence =
        'licence' in over
          ? over.licence
          : { key: KEY, checkedAt: NOW - 90_000, ok: true, rep: REP, dealer: 'Toyota of Fairview', dealerId: 'dlr_42', email: EMAIL, sites: [{ origin: TOYOTA, platform: 'dealerinspire' }, { origin: DEALER, platform: 'dealercom' }], lot: true, bgPerCar: 4 };
      const chrome = {
        runtime: { getManifest: () => ({ version: '1.3.0', host_permissions: DECLARED_HOSTS, content_scripts: [] }) },
        storage: {
          local: {
            get: async (k: unknown) => {
              if (over.storageThrows) throw new Error(`storage broke while reading ${KEY}`);
              return k === 'license' && licence !== undefined ? { license: licence } : {};
            },
            set: async () => { writes.push('storage.set'); },
            remove: async () => { writes.push('storage.remove'); },
          },
        },
        permissions: {
          contains: async () => true,
          getAll: async () => ({ origins: [`${TOYOTA}/*`, ...DECLARED_HOSTS] }),
          remove: async () => { writes.push('permissions.remove'); return true; },
          request: async () => { writes.push('permissions.request'); return true; },
        },
        scripting: {
          getRegisteredContentScripts: async () => [SCRIPT],
          registerContentScripts: async () => { writes.push('scripting.register'); },
          unregisterContentScripts: async () => { writes.push('scripting.unregister'); },
        },
        windows: { getCurrent: async () => { throw new Error('no window in the fake'); } },
        sidePanel: { open: async () => undefined },
      };
      const panel = new FakePage(w, PANEL_URL, {}, chrome);
      const page = new FakePage(w, 'about:blank', {});
      w.pagesList.push(page);
      if (over.panelOpen !== false) w.pagesList.push(panel);
      w.onGoto = (p, u) => {
        if (u === PANEL_URL) p.chrome = chrome;
      };
      w.onLoad = (p) => {
        if (p === panel) over.noise?.(w, panel);
      };
      const context = { page, account: account(), photoBytes: async () => { throw new Error('no photos'); } } as unknown as AdapterContext;
      return { w, panel, page, context, writes };
    }
    const diagFast = { timing: { ...fast.timing, diagnoseWaitMs: 5 } };
    /** No click, no navigation, no Facebook or dealer page, nothing queried in the panel's UI, nothing written. */
    const expectReadOnly = (w: FakeWorld, page: FakePage, writes: string[]) => {
      expect(writes).toEqual([]);
      expect(w.clicks).toEqual([]);
      expect(w.queried).toEqual([]);
      expect(page.gotos).toEqual([]);
      expect(w.created.flatMap((p) => p.gotos).filter((u) => u !== PANEL_URL)).toEqual([]);
      expect(w.pagesList.some((p) => p.url().startsWith(FACEBOOK_BASE_URL) || p.url().startsWith(DEALER))).toBe(false);
    };
    const notListening = (w: FakeWorld) => {
      expect(w.listening()).toBe(0);
      expect(w.workers.every((x) => x.listening() === 0)).toBe(true);
    };

    it('reports the licence summary, the grants, the registered scripts and the version, and writes nothing', async () => {
      const { w, page, context, writes } = diagWorld();
      const r = await adapter(diagFast).diagnoseStore(context);
      expect(r.licence).toEqual({
        present: true,
        has_key: true,
        ok: true,
        checked_age_s: expect.any(Number),
        refusal: null,
        sites: [{ origin: TOYOTA, platform: 'dealerinspire' }, { origin: DEALER, platform: 'dealercom' }],
        lot: true,
        bgPerCar: 4,
      });
      expect(r.licence.checked_age_s).toBeGreaterThanOrEqual(90);
      expect(r.licence.checked_age_s).toBeLessThan(120);
      expect(r.granted_origins).toEqual([...DECLARED_HOSTS, `${TOYOTA}/*`].sort());
      expect(r.registered_scripts).toEqual([{ id: `dealer:${DEALER}`, matches: [`${DEALER}/*`], js: ['src/content/dealer/dealer.js'] }]);
      expect(r.extension_version).toBe('1.3.0');
      expect(r.console).toEqual([]);
      expectReadOnly(w, page, writes);
      notListening(w);
    });

    it('never puts the licence key, the rep, the dealer, its id or an email in the output, even through console lines', async () => {
      const { w, page, context, writes } = diagWorld({
        noise: (w, panel) => {
          w.workers[0]!.emit('console', msg(`[market-lister] sites: validate failed for ${KEY} (${REP}, ${EMAIL})`, { worker: w.workers[0] }));
          w.emit('console', msg(`[market-lister] license refused token=${JWT} dealer dlr_42`, { page: panel }));
          w.emit('console', msg(`[market-lister] bearer ${JWT}`, { page: panel }));
        },
      });
      const r = await adapter(diagFast).diagnoseStore(context);
      const out = JSON.stringify(r);
      for (const secret of [KEY, REP, EMAIL, JWT, 'dlr_42', 'Toyota of Fairview', 'founder-b']) expect(out).not.toContain(secret);
      expect(r.console).toHaveLength(3);
      expect(r.console.every((l) => l.startsWith('[market-lister]') && l.includes('[redacted]'))).toBe(true);
      expectReadOnly(w, page, writes);
    });

    it("keeps only the Store's '[market-lister]' lines from its service worker (also one that starts later) and the panel, once each", async () => {
      const late = new FakeWorker(`chrome-extension://${EXT_ID}/background.js`);
      const other = new FakeWorker('chrome-extension://abcdefghijklmnopabcdefghijklmnop/sw.js');
      const { w, context } = diagWorld({
        noise: (w, panel) => {
          const sw = w.workers[0]!;
          const once = msg('[market-lister] sites: reconcile failed Error: Could not register dealer', { worker: sw });
          sw.emit('console', once);
          w.emit('console', once); // the context may report the same message again: kept once
          sw.emit('console', msg('unrelated worker chatter', { worker: sw }));
          w.emit('console', msg('[market-lister] from another extension', { worker: other }));
          w.emit('serviceworker', other);
          other.emit('console', msg('[market-lister] still another extension', { worker: other }));
          w.workers.push(late);
          w.emit('serviceworker', late);
          late.emit('console', msg('[market-lister] sites: desired 2, granted 1, registered 0', { worker: late }));
          w.emit('console', msg('[market-lister] panel: license ok', { page: panel }));
          w.emit('console', msg('[market-lister] from a dealer page', { page: new FakePage(w, `${DEALER}/x`, {}) }));
          w.emit('console', msg(`[market-lister] ${'x'.repeat(500)}`, { page: panel }));
        },
      });
      const r = await adapter(diagFast).diagnoseStore(context);
      expect(r.console.slice(0, 3)).toEqual([
        '[market-lister] sites: reconcile failed Error: Could not register dealer',
        '[market-lister] sites: desired 2, granted 1, registered 0',
        '[market-lister] panel: license ok',
      ]);
      expect(r.console).toHaveLength(4);
      expect(r.console[3]).toHaveLength(300);
      notListening(w);
      expect(other.listening()).toBe(0);
    });

    it('keeps at most 100 console lines', async () => {
      const { context } = diagWorld({
        noise: (w) => {
          for (let i = 0; i < 150; i++) w.workers[0]!.emit('console', msg(`[market-lister] line ${i}`, { worker: w.workers[0] }));
        },
      });
      const r = await adapter(diagFast).diagnoseStore(context);
      expect(r.console).toHaveLength(100);
      expect(r.console[99]).toBe('[market-lister] line 99');
    });

    it('reports a missing licence, and a refused one by its code only', async () => {
      const none = await adapter(diagFast).diagnoseStore(diagWorld({ licence: undefined }).context);
      expect(none.licence).toEqual({ present: false, has_key: false, ok: null, checked_age_s: null, refusal: null, sites: [], lot: null, bgPerCar: null });
      const refused = await adapter(diagFast).diagnoseStore(diagWorld({ licence: { key: KEY, checkedAt: NOW, ok: false, refusal: 'payment_failed', stale: true } }).context);
      expect(refused.licence).toEqual({ present: true, has_key: true, ok: false, stale: true, checked_age_s: expect.any(Number), refusal: 'payment_failed', sites: [], lot: null, bgPerCar: null });
      expect(JSON.stringify(refused)).not.toContain(KEY);
    });

    it('refuses an account outside the pilot list before it touches the page', async () => {
      expect(await refusal(adapter(diagFast).diagnoseStore(ctx('acc_other')))).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
    });

    it('closes the page it opened to reach the panel when the panel cannot open, writes nothing and stops listening', async () => {
      const { w, context, writes } = diagWorld({ panelOpen: false });
      expect(await refusal(adapter(diagFast).diagnoseStore(context))).toBe('STORE_PANEL_NOT_OPENED');
      expect(w.created).toHaveLength(1);
      expect(w.created.every((p) => p.isClosed())).toBe(true);
      expect(writes).toEqual([]);
      expect(w.clicks).toEqual([]);
      notListening(w);
    });

    it('fails with a fixed code, never the error text, when the panel read throws, and stops listening', async () => {
      const { w, context, writes } = diagWorld({ storageThrows: true });
      const message = await refusal(adapter(diagFast).diagnoseStore(context));
      expect(message).toBe('STORE_UI_DIAGNOSE_FAILED:Error');
      expect(message).not.toContain(KEY);
      expect(writes).toEqual([]);
      notListening(w);
    });
  });

  // Task str-6: on the G10 the Store extension id still carries the bridge build 1.4.3's service-worker registration,
  // so the Store 1.3.0 worker (whose reconcile registers 'dealer:<origin>') never took over. resetStoreServiceWorker
  // unregisters that one extension scope through CDP, has the caller relaunch the account browser once, and reports
  // the extension's workers, errors, registered scripts and grants before and after.
  describe('resetStoreServiceWorker: drops only the Store extension scope, relaunches once, reports before and after', () => {
    const SCOPE = `chrome-extension://${EXT_ID}/`;
    const OTHER_EXT = 'abcdefghijklmnopabcdefghijklmnop';
    const LOADER = `${SCOPE}service-worker-loader.js`;
    const TOKEN = 'abcdEFGH1234ijklMNOP5678qrst';
    const TOYOTA = 'https://www.pilot-toyota.example';
    const SCRIPT = { id: `dealer:${TOYOTA}`, matches: [`${TOYOTA}/*`], js: ['src/content/dealer/dealer.js'] };
    const ALLOWED = new Set(['ServiceWorker.enable', 'ServiceWorker.unregister', 'Emulation.clearDeviceMetricsOverride']);
    type Reg = { registrationId: string; scopeURL: string; isDeleted: boolean };
    type Ver = { versionId: string; registrationId: string; scriptURL: string; runningStatus: string; status: string };
    type Err = { errorMessage: string; registrationId: string; versionId: string; sourceURL: string; lineNumber: number; columnNumber: number };
    type Sent = { method: string; params?: unknown };
    type CdpState = { regs: Reg[]; vers: Ver[]; errs: Err[]; unregisterThrows?: boolean; enableThrows?: boolean; deletes?: boolean };

    class FakeCdp extends FakeEmitter {
      detached = false;
      constructor(private sent: Sent[], private st: CdpState) { super(); }
      async send(method: string, params?: unknown) {
        this.sent.push({ method, ...(params === undefined ? {} : { params }) });
        if (method === 'ServiceWorker.enable') {
          if (this.st.enableThrows) throw new Error('ServiceWorker domain not available');
          setTimeout(() => {
            this.emit('ServiceWorker.workerRegistrationUpdated', { registrations: this.st.regs });
            this.emit('ServiceWorker.workerVersionUpdated', { versions: this.st.vers });
            for (const e of this.st.errs) this.emit('ServiceWorker.workerErrorReported', { errorMessage: e });
          }, 1);
        }
        if (method === 'ServiceWorker.unregister') {
          if (this.st.unregisterThrows) throw new Error('Could not unregister');
          const scope = (params as { scopeURL: string }).scopeURL;
          if (this.st.deletes !== false) {
            setTimeout(() => this.emit('ServiceWorker.workerRegistrationUpdated', { registrations: this.st.regs.filter((r) => r.scopeURL === scope).map((r) => ({ ...r, isDeleted: true })) }), 1);
          }
        }
        return {};
      }
      async detach() { this.detached = true; }
    }

    const beforeRegs = (): Reg[] => [
      { registrationId: '7', scopeURL: SCOPE, isDeleted: false },
      { registrationId: '8', scopeURL: `chrome-extension://${OTHER_EXT}/`, isDeleted: false },
      { registrationId: '9', scopeURL: 'https://www.facebook.com/', isDeleted: false },
    ];
    const beforeVers = (): Ver[] => [
      { versionId: '70', registrationId: '7', scriptURL: `${SCOPE}background.js`, runningStatus: 'stopped', status: 'activated' },
      { versionId: '80', registrationId: '8', scriptURL: `chrome-extension://${OTHER_EXT}/sw.js`, runningStatus: 'running', status: 'activated' },
      { versionId: '90', registrationId: '9', scriptURL: 'https://www.facebook.com/sw.js', runningStatus: 'running', status: 'activated' },
    ];
    const beforeErrs = (): Err[] => [
      { errorMessage: `Uncaught TypeError: x is undefined token=${TOKEN}`, registrationId: '7', versionId: '70', sourceURL: `${SCOPE}background.js`, lineNumber: 3, columnNumber: 9 },
      { errorMessage: 'facebook worker error', registrationId: '9', versionId: '90', sourceURL: 'https://www.facebook.com/sw.js', lineNumber: 1, columnNumber: 1 },
    ];
    const msg = (text: string, from: { page?: FakePage; worker?: FakeWorker } = {}) => ({ text: () => text, page: () => from.page ?? null, worker: () => from.worker ?? null });

    function resetWorld(over: { regs?: Reg[]; unregisterThrows?: boolean; enableThrows?: boolean; noCdp?: boolean; deletes?: boolean; afterLoader?: boolean; afterPanelOpen?: boolean; relaunchThrows?: boolean } = {}) {
      const sent: Sent[] = [];
      const sessions: FakeCdp[] = [];
      const writes: string[] = [];
      // The browser as it is now: the bridge's registration under the Store's id.
      const old = new FakeWorld();
      const oldPage = new FakePage(old, 'about:blank', {});
      old.pagesList.push(oldPage);
      const beforeState: CdpState = { regs: over.regs ?? beforeRegs(), vers: beforeVers(), errs: beforeErrs(), unregisterThrows: over.unregisterThrows, enableThrows: over.enableThrows, deletes: over.deletes };
      if (!over.noCdp) {
        old.cdpFor = () => {
          const c = new FakeCdp(sent, beforeState);
          sessions.push(c);
          return c;
        };
      }
      // The browser after the relaunch: the Store's own worker.
      const fresh = new FakeWorld();
      fresh.workers = over.afterLoader === false ? [] : [new FakeWorker(LOADER)];
      const freshPage = new FakePage(fresh, 'about:blank', {});
      fresh.pagesList.push(freshPage);
      const afterState: CdpState = {
        regs: [{ registrationId: '11', scopeURL: SCOPE, isDeleted: false }, { registrationId: '9', scopeURL: 'https://www.facebook.com/', isDeleted: false }],
        vers: over.afterLoader === false ? [] : [{ versionId: '110', registrationId: '11', scriptURL: LOADER, runningStatus: 'running', status: 'activated' }],
        errs: [],
      };
      fresh.cdpFor = () => {
        const c = new FakeCdp(sent, afterState);
        sessions.push(c);
        return c;
      };
      const chrome = {
        runtime: { getManifest: () => ({ version: '1.3.0', host_permissions: [], content_scripts: [] }) },
        storage: {
          local: {
            get: async (k: unknown) => (k === 'license' ? { license: { key: 'DRD-7Q4K', ok: true, checkedAt: Date.now(), sites: [{ origin: TOYOTA, platform: 'dealercom' }] } } : {}),
            set: async () => { writes.push('storage.set'); },
            remove: async () => { writes.push('storage.remove'); },
            clear: async () => { writes.push('storage.clear'); },
          },
        },
        permissions: {
          contains: async () => true,
          getAll: async () => ({ origins: [`${TOYOTA}/*`] }),
          remove: async () => { writes.push('permissions.remove'); return true; },
          request: async () => { writes.push('permissions.request'); return true; },
        },
        scripting: {
          getRegisteredContentScripts: async () => [SCRIPT],
          registerContentScripts: async () => { writes.push('scripting.register'); },
          unregisterContentScripts: async () => { writes.push('scripting.unregister'); },
        },
        windows: { getCurrent: async () => { throw new Error('no window in the fake'); } },
        sidePanel: { open: async () => undefined },
      };
      const panel = new FakePage(fresh, PANEL_URL, {}, chrome);
      if (over.afterPanelOpen !== false) fresh.pagesList.push(panel);
      fresh.onGoto = (p, u) => {
        if (u === PANEL_URL) p.chrome = chrome;
      };
      fresh.onLoad = (p) => {
        if (p === panel && fresh.workers[0]) fresh.emit('console', msg(`[market-lister] sites: desired 1, granted 1, registered 1 key=${TOKEN}`, { worker: fresh.workers[0] }));
      };
      let relaunches = 0;
      const relaunch = async () => {
        relaunches++;
        // The caller closes this account's browser through BrowserSupervisor and opens it again.
        for (const p of old.pagesList) p.closed = true;
        if (over.relaunchThrows) throw new Error('the browser did not start');
        return freshPage as unknown as Page;
      };
      const context = { page: oldPage, account: account(), photoBytes: async () => { throw new Error('no photos'); } } as unknown as AdapterContext;
      return { old, fresh, oldPage, freshPage, panel, context, relaunch, relaunches: () => relaunches, sent, sessions, writes };
    }
    const resetFast = { timing: { ...fast.timing, diagnoseWaitMs: 5, swReadMs: 50, swDeleteMs: 50, swRestartMs: 50 } };
    /** Only the ServiceWorker domain and the panel's viewport reset; never Storage, Network, cookies or another scope. */
    const expectOnlyOurScope = (sent: Sent[]) => {
      expect(sent.filter((s) => !ALLOWED.has(s.method))).toEqual([]);
      expect(sent.some((s) => s.method !== 'Emulation.clearDeviceMetricsOverride' && /clear|cookie|Storage\.|Network\./i.test(s.method))).toBe(false);
      expect(sent.filter((s) => s.method === 'ServiceWorker.unregister').every((s) => (s.params as { scopeURL: string }).scopeURL === SCOPE)).toBe(true);
    };
    const expectNothingDone = (w: { old: FakeWorld; fresh: FakeWorld; writes: string[] }) => {
      expect(w.writes).toEqual([]);
      expect([...w.old.clicks, ...w.fresh.clicks]).toEqual([]);
      expect([...w.old.queried, ...w.fresh.queried]).toEqual([]);
      const gotos = [...w.old.pagesList, ...w.fresh.pagesList].flatMap((p) => p.gotos);
      expect(gotos.filter((u) => u !== PANEL_URL)).toEqual([]);
    };
    const allDetached = (sessions: FakeCdp[]) => {
      expect(sessions.length).toBeGreaterThan(0);
      expect(sessions.every((c) => c.detached)).toBe(true);
    };

    it('unregisters only the Store scope, relaunches once and reports the workers, errors, scripts and grants before and after', async () => {
      const w = resetWorld();
      const r = await adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch);
      expect(w.relaunches()).toBe(1);
      expect(w.sent.filter((s) => s.method === 'ServiceWorker.unregister')).toEqual([{ method: 'ServiceWorker.unregister', params: { scopeURL: SCOPE } }]);
      expectOnlyOurScope(w.sent);
      expect(r.unregistered).toBe(true);
      expect(r.deleted_before_relaunch).toBe(true);
      expect(r.before.registrations).toEqual([{ registration_id: '7', scope_url: SCOPE, deleted: false }]);
      expect(r.before.workers).toEqual([{ version_id: '70', registration_id: '7', script_url: `${SCOPE}background.js`, running_status: 'stopped', status: 'activated' }]);
      expect(r.before.errors).toHaveLength(1);
      expect(r.before.errors[0]).toContain('Uncaught TypeError');
      expect(r.after.store_worker_seen).toBe(true);
      expect(r.after.workers).toEqual([{ version_id: '110', registration_id: '11', script_url: LOADER, running_status: 'running', status: 'activated' }]);
      expect(r.after.registrations).toEqual([{ registration_id: '11', scope_url: SCOPE, deleted: false }]);
      expect(r.after.errors).toEqual([]);
      expect(r.after.registered_scripts).toEqual([SCRIPT]);
      expect(r.after.granted_origins).toEqual([`${TOYOTA}/*`]);
      expect(r.after.extension_version).toBe('1.3.0');
      expect(r.after.console).toEqual(['[market-lister] sites: desired 1, granted 1, registered 1 key=[redacted]']);
      expect(r.after.read_error).toBeNull();
      // Nothing of another extension or a web origin is reported, and no secret leaves.
      const out = JSON.stringify(r);
      for (const s of [OTHER_EXT, 'facebook.com', TOKEN, 'DRD-7Q4K', 'facebook worker error']) expect(out).not.toContain(s);
      expectNothingDone(w);
      allDetached(w.sessions);
      expect(w.fresh.created.every((p) => p.isClosed())).toBe(true);
      expect(w.fresh.listening()).toBe(0);
      expect(w.fresh.workers.every((x) => x.listening() === 0)).toBe(true);
    });

    it('unregisters nothing when the Store scope has no registration, and still relaunches once and reports', async () => {
      const w = resetWorld({ regs: beforeRegs().filter((x) => x.scopeURL !== SCOPE) });
      const r = await adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch);
      expect(w.sent.some((s) => s.method === 'ServiceWorker.unregister')).toBe(false);
      expect(r.unregistered).toBe(false);
      expect(r.deleted_before_relaunch).toBe(false);
      expect(r.before.registrations).toEqual([]);
      expect(w.relaunches()).toBe(1);
      expect(r.after.store_worker_seen).toBe(true);
      expectOnlyOurScope(w.sent);
      allDetached(w.sessions);
    });

    it('reports a refused unregister as false, never retries it, and still relaunches once', async () => {
      const w = resetWorld({ unregisterThrows: true });
      const r = await adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch);
      expect(w.sent.filter((s) => s.method === 'ServiceWorker.unregister')).toHaveLength(1);
      expect(r.unregistered).toBe(false);
      expect(r.deleted_before_relaunch).toBe(false);
      expect(w.relaunches()).toBe(1);
      expectOnlyOurScope(w.sent);
      allDetached(w.sessions);
    });

    it('says so when the registration is not reported deleted before the relaunch', async () => {
      const w = resetWorld({ deletes: false });
      const r = await adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch);
      expect(r.unregistered).toBe(true);
      expect(r.deleted_before_relaunch).toBe(false);
      expect(w.relaunches()).toBe(1);
    });

    it('reports a Store worker that does not come back, still reading the panel', async () => {
      const w = resetWorld({ afterLoader: false });
      const r = await adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch);
      expect(r.after.store_worker_seen).toBe(false);
      expect(r.after.workers).toEqual([]);
      expect(r.after.registered_scripts).toEqual([SCRIPT]);
      expect(w.relaunches()).toBe(1);
      allDetached(w.sessions);
    });

    it('reports a panel that cannot open after the relaunch by its code, closing the page it opened', async () => {
      const w = resetWorld({ afterPanelOpen: false });
      const r = await adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch);
      expect(r.after.read_error).toBe('STORE_PANEL_NOT_OPENED');
      expect(r.after.registered_scripts).toEqual([]);
      expect(r.after.granted_origins).toEqual([]);
      expect(r.after.store_worker_seen).toBe(true);
      expect(r.unregistered).toBe(true);
      expect(w.fresh.created).toHaveLength(1);
      expect(w.fresh.created.every((p) => p.isClosed())).toBe(true);
      expect(w.relaunches()).toBe(1);
      expectNothingDone(w);
      allDetached(w.sessions);
      expect(w.fresh.listening()).toBe(0);
    });

    it('refuses an account outside the pilot list before it touches the page, and never relaunches', async () => {
      let relaunches = 0;
      const relaunch = async () => {
        relaunches++;
        return {} as Page;
      };
      expect(await refusal(adapter(resetFast).resetStoreServiceWorker(ctx('acc_other'), relaunch))).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
      expect(relaunches).toBe(0);
    });

    it('fails with a fixed code and never relaunches when no CDP session opens', async () => {
      const w = resetWorld({ noCdp: true });
      expect(await refusal(adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch))).toBe('STORE_SW_CDP_UNAVAILABLE');
      expect(w.relaunches()).toBe(0);
      expect(w.sent).toEqual([]);
    });

    it('fails with a fixed code, detaches and never relaunches when the ServiceWorker domain cannot be enabled', async () => {
      const w = resetWorld({ enableThrows: true });
      expect(await refusal(adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch))).toBe('STORE_SW_CDP_UNAVAILABLE');
      expect(w.relaunches()).toBe(0);
      expect(w.sent.some((s) => s.method === 'ServiceWorker.unregister')).toBe(false);
      allDetached(w.sessions);
    });

    it('fails with a fixed code, never the error text, when the relaunch fails, after one attempt', async () => {
      const w = resetWorld({ relaunchThrows: true });
      const message = await refusal(adapter(resetFast).resetStoreServiceWorker(w.context, w.relaunch));
      expect(message).toBe('STORE_SW_RELAUNCH_FAILED:Error');
      expect(w.relaunches()).toBe(1);
      expectOnlyOurScope(w.sent);
      allDetached(w.sessions);
    });
  });
});

// Inventory sprint (2026-12-01): the dealer sites the operator may open come from the cloud's heartbeat answer
// (dealer_origins), no longer from a constant in the worker. Nothing here opens a page: preflightCreate is the
// operator's own check of a listing package, the first thing a CREATE_LISTING job runs.
describe('dealer website origins from the cloud (heartbeat dealer_origins)', () => {
  const OTHER = 'https://www.second-dealer.test';
  const PILOT_SITE = 'https://www.pilot-toyota.example';
  const opens = (a: { preflightCreate?: (p: ListingPackage) => void }, origin: string) => {
    try {
      a.preflightCreate!(pkg({ source_url: `${origin}/used/x.htm` }));
      return true;
    } catch (err) {
      expect(err).toBeInstanceOf(PreconditionError);
      expect((err as Error).message).toBe('STORE_SOURCE_NOT_ALLOWED');
      return false;
    }
  };
  const job: AdapterJob = { account_id: PILOT, facebook_posting: true };
  /** The three ways main.ts builds the Store-UI selection, each following `current`. */
  const selections = (current: () => readonly string[] | undefined) => ({
    'one pilot account': dealerOriginsResolver((storeUiDealerOrigins) => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: EXT_ID, storeUiDealerOrigins }), current),
    'the pilot list': dealerOriginsResolver((storeUiDealerOrigins) => pilotListAdapterResolver({ via: 'store-ui', pilotAccountIds: [PILOT, 'acc_two'], storeUiExtensionId: EXT_ID, storeUiDealerOrigins }), current),
    'accounts from the cloud': dealerOriginsResolver((storeUiDealerOrigins) => cloudFlagAdapterResolver({ via: 'store-ui', storeUiExtensionId: EXT_ID, storeUiDealerOrigins }), current),
  });
  const MODES = ['one pilot account', 'the pilot list', 'accounts from the cloud'] as const;

  describe('reading the field', () => {
    it('absent (an older cloud) is undefined; a list is taken as it is, an empty one included', () => {
      expect(parseCloudDealerOrigins(undefined)).toEqual({ origins: undefined, invalid: 0 });
      expect(parseCloudDealerOrigins([])).toEqual({ origins: [], invalid: 0 });
      expect(parseCloudDealerOrigins([DEALER, OTHER])).toEqual({ origins: [DEALER, OTHER], invalid: 0 });
    });
    it('normalizes letter case and a trailing slash, and drops repeats', () => {
      expect(parseCloudDealerOrigins(['https://WWW.Fixture-Dealer.test/', DEALER, 'https://shop.example:8443'])).toEqual({ origins: [DEALER, 'https://shop.example:8443'], invalid: 0 });
    });
    it.each([
      ['http', 'http://www.fixture-dealer.test'],
      ['a path', `${DEALER}/used`],
      ['a query', `${DEALER}?x=1`],
      ['an empty query', `${DEALER}/?`],
      ['a fragment', `${DEALER}/#top`],
      ['credentials', 'https://user:pw@www.fixture-dealer.test'],
      ['a user name', 'https://user@www.fixture-dealer.test'],
      ['a bare host', 'www.fixture-dealer.test'],
      ['a wildcard', 'https://*.fixture-dealer.test'],
      ['another scheme', 'chrome-extension://hjioofifbjbeieneiaebbfglmjfahlio'],
      ['a number', 42],
      ['null', null],
      ['the placeholder for "none"', NO_DEALER_ORIGIN],
      ['an overlong entry', `https://${'a'.repeat(300)}.test`],
    ])('ignores an entry with %s and counts it', (_name, entry) => {
      expect(parseCloudDealerOrigins([entry, DEALER])).toEqual({ origins: [DEALER], invalid: 1 });
      expect(parseCloudDealerOrigins([entry])).toEqual({ origins: [], invalid: 1 });
    });
    it('a field that is present but not a list opens nothing (never the default)', () => {
      for (const raw of [null, DEALER, { 0: DEALER }, 7]) expect(parseCloudDealerOrigins(raw)).toEqual({ origins: [], invalid: 1 });
    });
    it('absent falls back to the built-in default; an empty list becomes the origin that matches nothing', () => {
      expect(effectiveDealerOrigins(undefined)).toBe(STORE_UI_DEFAULT_DEALER_ORIGINS);
      expect(effectiveDealerOrigins([DEALER])).toEqual([DEALER]);
      expect(effectiveDealerOrigins([])).toEqual([NO_DEALER_ORIGIN]);
      expect(new URL(NO_DEALER_ORIGIN).hostname.endsWith('.invalid')).toBe(true); // RFC 2606: never resolves
    });
  });

  describe.each(MODES)('the adapter selection for %s', (mode) => {
    it('a listed origin opens and an unlisted one is refused STORE_SOURCE_NOT_ALLOWED', () => {
      const fb = selections(() => [DEALER])[mode]('facebook_marketplace', job);
      expect(opens(fb, DEALER)).toBe(true);
      expect(opens(fb, OTHER)).toBe(false);
      // The cloud's list is authoritative: the old built-in default is not added to it.
      expect(opens(fb, PILOT_SITE)).toBe(false);
    });
    it('an empty list refuses every dealer page, and still hands out the adapter (jobs that open no dealer page go on)', () => {
      const resolve = selections(() => [])[mode];
      const fb = resolve('facebook_marketplace', job);
      for (const origin of [DEALER, OTHER, PILOT_SITE, 'https://example.com']) expect(opens(fb, origin), origin).toBe(false);
      expect(fb.platform).toBe('facebook_marketplace');
      expect(typeof fb.readInbox).toBe('function');
      // Without a job (the sign-in's session check) there is an adapter as well.
      expect(typeof resolve('facebook_marketplace').checkSession).toBe('function');
    });
    it('an absent field (an older cloud) uses the built-in default', () => {
      const fb = selections(() => undefined)[mode]('facebook_marketplace', job);
      expect(opens(fb, PILOT_SITE)).toBe(true);
      expect(opens(fb, DEALER)).toBe(false);
    });
    it('a job uses the list current when it starts; an unchanged list keeps the same operator', () => {
      let current: readonly string[] | undefined = [DEALER];
      const resolve = selections(() => current)[mode];
      const first = resolve('facebook_marketplace', job);
      expect(resolve('facebook_marketplace', job)).toBe(first); // same list: the operator and what it remembers stay
      expect(opens(first, DEALER)).toBe(true);
      current = [OTHER]; // the next heartbeat brought another list
      const second = resolve('facebook_marketplace', job);
      expect(second).not.toBe(first);
      expect(opens(second, OTHER)).toBe(true);
      expect(opens(second, DEALER)).toBe(false);
      current = []; // the dealership's site was removed
      expect(opens(resolve('facebook_marketplace', job), OTHER)).toBe(false);
      current = undefined; // the cloud was rolled back to one without the field
      expect(opens(resolve('facebook_marketplace', job), PILOT_SITE)).toBe(true);
      current = [OTHER, DEALER];
      const both = resolve('facebook_marketplace', job);
      expect(opens(both, OTHER) && opens(both, DEALER)).toBe(true);
    });
    it('other platforms resolve as before, whatever the list says', () => {
      for (const list of [[DEALER], [], undefined]) {
        const resolve = selections(() => list)[mode];
        expect(resolve('testmarket').platform).toBe('testmarket');
        expect(() => resolve('craigslist')).toThrow('external gate not passed');
      }
    });
  });

  it('a wrong setting still stops the worker at its start, not at its first job', () => {
    expect(() => dealerOriginsResolver((storeUiDealerOrigins) => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: PILOT, storeUiExtensionId: 'not-an-id', storeUiDealerOrigins }), () => undefined)).toThrow('extensionId must be a Chrome extension id');
  });

  it('from-cloud accounts: the cloud flag still decides, with any list', () => {
    const resolve = selections(() => [DEALER])['accounts from the cloud'];
    expect(() => resolve('facebook_marketplace', { account_id: PILOT })).toThrow(FACEBOOK_NOT_PILOT_MESSAGE);
    expect(() => selections(() => [])['accounts from the cloud']('facebook_marketplace', { account_id: PILOT, facebook_posting: false })).toThrow(FACEBOOK_NOT_PILOT_MESSAGE);
  });

  describe('the runner takes the list from each heartbeat answer', () => {
    function harness() {
      let answer: Record<string, unknown> = {};
      const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
      const deps = {
        client: { heartbeat: async () => ({ accounts: [], enrollments: [], ...answer }) },
        journal: { recover: () => [], unreported: () => [] },
        browsers: { state: () => 'STOPPED', close: async () => undefined, closeAll: async () => undefined },
        logger: { log: (level: string, msg: string, fields?: Record<string, unknown>) => void logs.push({ level, msg, fields }) },
      };
      const runner = new WorkerRunner(deps as never, { pollMs: 10, heartbeatMs: 1, maxConcurrent: 1, agentVersion: 't', liveView: false });
      const beat = async (fields: Record<string, unknown>) => {
        answer = fields;
        await (runner as unknown as { heartbeat(): Promise<void> }).heartbeat();
      };
      return { runner, logs, beat };
    }

    it('undefined before any answer and when the cloud leaves the field out; the list, also an empty one, when it sends it', async () => {
      const h = harness();
      expect(h.runner.dealerOrigins()).toBeUndefined();
      await h.beat({});
      expect(h.runner.dealerOrigins()).toBeUndefined();
      await h.beat({ dealer_origins: [DEALER, OTHER] });
      expect(h.runner.dealerOrigins()).toEqual([DEALER, OTHER]);
      await h.beat({ dealer_origins: [] });
      expect(h.runner.dealerOrigins()).toEqual([]);
      await h.beat({});
      expect(h.runner.dealerOrigins()).toBeUndefined();
    });

    it('invalid entries are ignored with one warning, however often the same answer comes, and are never copied into the log', async () => {
      const h = harness();
      for (let i = 0; i < 4; i++) await h.beat({ dealer_origins: [DEALER, 'http://insecure.example', `${OTHER}/path`] });
      expect(h.runner.dealerOrigins()).toEqual([DEALER]);
      const warnings = h.logs.filter((l) => l.level === 'warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.fields).toEqual({ ignored: 2, kept: 1 });
      expect(JSON.stringify(h.logs)).not.toContain('insecure.example');
      await h.beat({ dealer_origins: [DEALER] }); // corrected
      await h.beat({ dealer_origins: [DEALER, 'ftp://x'] }); // a new problem warns again
      expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(2);
    });

    it('says once when the list changes, and warns in plain words when it becomes empty', async () => {
      const h = harness();
      for (let i = 0; i < 3; i++) await h.beat({ dealer_origins: [DEALER] });
      expect(h.logs.filter((l) => l.msg === 'dealer website origins from the cloud')).toHaveLength(1);
      for (let i = 0; i < 3; i++) await h.beat({ dealer_origins: [] });
      const empty = h.logs.filter((l) => l.level === 'warn');
      expect(empty).toHaveLength(1);
      expect(empty[0]?.msg).toContain('the cloud lists no dealer website for this dealership');
    });

    it('wired as main.ts wires it: the job resolved after a heartbeat runs with that heartbeat list', async () => {
      const h = harness();
      const resolve = dealerOriginsResolver(
        (storeUiDealerOrigins) => cloudFlagAdapterResolver({ via: 'store-ui', storeUiExtensionId: EXT_ID, storeUiDealerOrigins }),
        () => h.runner.dealerOrigins(),
      );
      expect(opens(resolve('facebook_marketplace', job), PILOT_SITE)).toBe(true); // no answer yet: the default
      await h.beat({ dealer_origins: [DEALER] });
      expect(opens(resolve('facebook_marketplace', job), DEALER)).toBe(true);
      expect(opens(resolve('facebook_marketplace', job), PILOT_SITE)).toBe(false);
      await h.beat({ dealer_origins: [] });
      expect(opens(resolve('facebook_marketplace', job), DEALER)).toBe(false);
      await h.beat({ dealer_origins: ['not an origin'] });
      expect(opens(resolve('facebook_marketplace', job), DEALER)).toBe(false);
    });
  });
});
