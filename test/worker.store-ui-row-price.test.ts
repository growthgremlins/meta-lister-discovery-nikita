import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/shared/log.js';
import { setRowPrice } from '../src/worker/adapters/store_ui_facebook.js';
import { MARKET_LISTER_STORE_TEST_ID, keyedStoreCopy } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import { DEALER_ORIGIN, DEALER_VDP_PATH, FAKE_CONTEXT_OPTIONS, FIXTURE_VEHICLE, LICENSE_FIXTURE_KEY, fakeLaunchArgsWithStore, startFakeFacebook, type FakeFacebook } from './fixtures/facebook-fake/server.js';

/**
 * #374, D79: the approved price (documentary fee included) goes into the price box of the ORIGINAL Store 1.3.0 panel
 * before Fill, in a real browser. Fixture licence, fake hosts, a queue entry written here; Facebook is never opened.
 */
describe("the Store's own price box takes the approved price (Store 1.3.0 panel)", () => {
  let fake: FakeFacebook | undefined;
  let context: BrowserContext | undefined;
  let panel: Page;
  let root = '';
  const SITE = FIXTURE_VEHICLE.askingPrice;
  const timing = { uiMs: 5_000, pollMs: 25 };
  const vin = FIXTURE_VEHICLE.vin;
  const box = () => panel.locator(`:is(li.row, div.hero-wrap)[data-vin="${vin}"] input[data-field="manualPrice"]`);
  const stored = () => panel.evaluate(`chrome.storage.local.get('vehicleQueue').then((s) => s.vehicleQueue[${JSON.stringify(vin)}].manualPrice ?? null)`);

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-374-price-'));
    fake = await startFakeFacebook({ licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
    const ext = keyedStoreCopy(root);
    context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
      channel: 'chromium',
      headless: true,
      ...FAKE_CONTEXT_OPTIONS,
      args: [...fakeLaunchArgsWithStore(fake), '--ignore-certificate-errors', `--disable-extensions-except=${ext.dir}`, `--load-extension=${ext.dir}`],
    });
    if (context.serviceWorkers().length === 0) await context.waitForEvent('serviceworker', { timeout: 30_000 });
    panel = await context.newPage();
    await panel.goto(`chrome-extension://${MARKET_LISTER_STORE_TEST_ID}/src/panel/index.html`);
    await panel.locator('input[data-field="accessKey"]').fill(LICENSE_FIXTURE_KEY);
    await panel.locator('[data-action="save-key"]').click();
    await panel.locator('.license-footer').waitFor({ timeout: 20_000 });
  }, 120_000);
  afterAll(async () => {
    await context?.close().catch(() => undefined);
    await fake?.close().catch(() => undefined);
    if (root) rmSync(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    const entry = {
      vehicle: { vin, stockNumber: FIXTURE_VEHICLE.stockNumber, type: 'used', year: FIXTURE_VEHICLE.year, make: FIXTURE_VEHICLE.make, model: FIXTURE_VEHICLE.model, odometer: FIXTURE_VEHICLE.odometer, price: SITE, vdpUrl: `${DEALER_ORIGIN}${DEALER_VDP_PATH}` },
      status: 'queued',
      grabbedAt: Date.now(),
    };
    await panel.evaluate(`chrome.storage.local.set({ vehicleQueue: { ${JSON.stringify(vin)}: ${JSON.stringify(entry)} } })`);
    await panel.reload();
    await box().waitFor({ timeout: 20_000 });
  });

  it('a row lower by the documentary fee shows and saves the approved price', async () => {
    expect((await box().inputValue()).replace(/\D/g, '')).toBe(String(SITE));
    const lines: string[] = [];
    await setRowPrice(panel, vin, SITE + 225, timing, createLogger({}, (l) => lines.push(l)));
    expect(await stored()).toBe(SITE + 225);
    await panel.reload();
    await expect.poll(async () => (await box().inputValue()).replace(/\D/g, ''), { timeout: 10_000 }).toBe(String(SITE + 225));
    expect(lines.filter((l) => l.includes('store row: price set'))).toHaveLength(1);
  });

  it.each([['the same', 0], ['lower than the website', -225], ['higher by more than a fee', 1_000]])('an approved price that is %s changes nothing', async (_name, diff) => {
    await setRowPrice(panel, vin, SITE + diff, timing, createLogger({}, () => undefined));
    expect(await stored()).toBeNull();
  });

  it('a price left over from an earlier create is replaced, also by the website price when the approved one is out of reach', async () => {
    const effective = () => panel.evaluate(`chrome.storage.local.get('vehicleQueue').then((s) => s.vehicleQueue[${JSON.stringify(vin)}].manualPrice ?? s.vehicleQueue[${JSON.stringify(vin)}].vehicle.price)`);
    await box().fill(String(SITE + 2_225));
    await box().blur();
    await expect.poll(stored, { timeout: 10_000 }).toBe(SITE + 2_225);
    await setRowPrice(panel, vin, SITE + 225, timing, createLogger({}, () => undefined));
    expect(await effective()).toBe(SITE + 225);
    await setRowPrice(panel, vin, SITE + 2_225, timing, createLogger({}, () => undefined));
    expect(await effective()).toBe(SITE);
  });
});
