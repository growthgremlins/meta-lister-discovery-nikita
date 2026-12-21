import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { queuedColors } from '../src/worker/adapters/store_ui_facebook.js';
import { STORE_DESCRIPTION, VEHICLES, storeTextOf } from './tools/autonomous-pilot-listing-fixtures.js';

/**
 * LABEL: SIMULATED. The e2e-5a fixtures against the pinned Store 1.3.0 build's own description store, in Node (no
 * browser, no Facebook). The headed rehearsal (test/e2e.autonomous-pilot-listing.test.ts) types whatever the Store saved
 * for a vehicle, and its pre-Publish form check compares that with the approved hash of storeTextOf. A fixture text the
 * Store refuses to save makes the Store type its own template and the create stop at STORE_FORM_MISMATCH:Description
 * (CI run 47476370989), which only the Linux headed run would show.
 *
 * Runs the vendored module unchanged (test/fixtures/extensions is a byte-exact pin): its export `c` is setDescription,
 * the service worker's describe `save` (sw.ts imports it as `y`). chrome.storage.local is an in-memory stand-in.
 */

const QUEUE_MODULE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'extensions', 'market-lister-store-1.3.0', 'assets', 'queue-BR0zyXVZ.js');

type SetDescription = (vin: string, copy: { text: string; model: string; prompt: string; at: number; lang: string }) => Promise<void>;

const store: Record<string, unknown> = {};
const warnings: string[] = [];
let setDescription: SetDescription;
/** The Store's own save of the cars a dealer page sent (its export `i`). */
let addVehicles: (cars: unknown[]) => Promise<{ added: number }>;
let savedChrome: unknown;
const savedWarn = console.warn;

beforeAll(async () => {
  savedChrome = (globalThis as { chrome?: unknown }).chrome;
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
        set: async (o: Record<string, unknown>) => void Object.assign(store, structuredClone(o)),
        remove: async (k: string) => void delete store[k],
      },
      onChanged: { addListener: () => undefined },
    },
    runtime: { id: 'fixture', onMessage: { addListener: () => undefined }, sendMessage: async () => undefined },
  };
  console.warn = (...a: unknown[]) => void warnings.push(a.map(String).join(' '));
  const mod = (await import(pathToFileURL(QUEUE_MODULE).href)) as { c: SetDescription; i: typeof addVehicles };
  setDescription = mod.c;
  addVehicles = mod.i;
});

afterAll(() => {
  console.warn = savedWarn;
  (globalThis as { chrome?: unknown }).chrome = savedChrome;
});

/** What the Store keeps for this vehicle after its describe call answered `text`: the saved text, or null (template). */
async function savedAfterDescribe(v: (typeof VEHICLES)[keyof typeof VEHICLES], text: string): Promise<string | null> {
  for (const k of Object.keys(store)) delete store[k];
  store['vehicleQueue'] = {
    [v.vin]: {
      vehicle: { vin: v.vin, stockNumber: v.stockNumber, type: 'used', year: v.year, make: v.make, model: v.model, trim: v.trim, odometer: v.mileage, price: v.priceUsd, vdpUrl: `https://dealer.example.test${v.path}` },
      status: 'queued',
      grabbedAt: 1,
    },
  };
  await setDescription(v.vin, { text, model: 'fixture-model', prompt: 'G', at: 1, lang: 'en' });
  const copy = (store['vehicleCopy'] as Record<string, { text?: string }> | undefined)?.[v.vin];
  return copy?.text ?? null;
}

describe('e2e-5a fixtures against the pinned Store 1.3.0 description store', () => {
  it('the Store saves every rehearsal vehicle\'s storeTextOf, so the headed create types the approved text', async () => {
    for (const v of Object.values(VEHICLES)) {
      warnings.length = 0;
      expect(await savedAfterDescribe(v, storeTextOf(v)), `${v.key}: ${warnings.join(' | ')}`).toBe(storeTextOf(v));
    }
  });

  it('a describe text naming the stock number is not saved (the Store keeps its template): why 5b puts the line on the listing', async () => {
    warnings.length = 0;
    expect(await savedAfterDescribe(VEHICLES.V1, `${STORE_DESCRIPTION} Stock #: ${VEHICLES.V1.stockNumber}`)).toBeNull();
    expect(warnings).toEqual(["[market-lister] setDescription: the text names the car's VIN or stock number, keeping the template"]);
  });
});

describe('#374 queuedColors against the queue the pinned Store 1.3.0 saves', () => {
  it('reads the dealer color names of the one car, and no other storage key', async () => {
    for (const k of Object.keys(store)) delete store[k];
    const v = VEHICLES.V1;
    const car = { vin: v.vin, stockNumber: v.stockNumber, type: 'used', year: v.year, make: v.make, model: v.model, trim: v.trim, odometer: v.mileage, price: v.priceUsd, vdpUrl: `https://dealer.example.test${v.path}` };
    expect((await addVehicles([{ ...car, exteriorColor: 'Dark Cosmos', interiorColor: 'Boulder SofTex/fabric mixed media trim' }])).added).toBe(1);
    const asked: string[] = [];
    const c = (globalThis as unknown as { chrome: { storage: { local: { get: (k: string) => Promise<Record<string, unknown>> } } } }).chrome;
    const get = c.storage.local.get;
    c.storage.local.get = (k) => (asked.push(k), get(k));
    try {
      const panel = { evaluate: (fn: (a: unknown) => unknown, arg: unknown) => fn(arg) } as unknown as Page;
      expect(await queuedColors(panel, v.vin)).toEqual({ exterior: 'Dark Cosmos', interior: 'Boulder SofTex/fabric mixed media trim' });
      expect(await queuedColors(panel, 'NOT-QUEUED')).toEqual({});
      expect(new Set(asked)).toEqual(new Set(['vehicleQueue']));
    } finally {
      c.storage.local.get = get;
    }
  });
});
