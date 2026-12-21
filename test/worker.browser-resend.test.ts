import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Request } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import type { AccountTarget, ListingPackage } from '../src/shared/protocol.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { testmarketAdapter } from '../src/worker/adapters/testmarket.js';
import type { AdapterContext } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { fixtureSignIn } from './helpers/enroll.js';
import { Evidence } from './helpers/evidence.js';
import { createFaultProxy, type FaultProxy } from './helpers/fault-proxy.js';
import { solidPng } from './helpers/png.js';

/**
 * P1 of the fault-suite plan, measured at the adapter level: the reply to the listing form is cut after testmarket
 * applied it, with no resend guard. Our adapter must load the form once and send it once (asserted). testmarket's own
 * count then shows whether the browser sent the form again by itself (gate, not an assertion). testmarket only.
 */

const SELLER = { username: 'sam.resend', password: 'e2e-resend-password-1' }; // TEST FIXTURE (owned test data)
const ACCOUNT_ID = 'acc_resend1';
const PHOTO = solidPng(16, 12, [120, 40, 160]);
const PKG: ListingPackage = {
  listing_id: 'lst_resend1',
  vehicle_id: 'veh_resend1',
  vehicle_version: 1,
  vin: '1M8GDM9AXKP630001',
  stock_number: 'R630001',
  year: 2020,
  make: 'Mazda',
  model: 'CX-5',
  trim: 'Touring',
  mileage: 51000,
  price_usd: 19995,
  title: '2020 Mazda CX-5 Touring',
  description: 'Browser resend check vehicle.',
  photos: [{ photo_id: 'pho_resend1', sha256: sha256Hex(PHOTO), content_type: 'image/png' }],
};

let tm: TestmarketServer;
let proxy: FaultProxy;
let browsers: BrowserSupervisor;
let profiles: string;
let evidence: Evidence;

beforeAll(async () => {
  evidence = new Evidence('browser-resend');
  tm = await createTestmarketServer({ controlToken: 'resend-test-control-token' });
  tm.store.createUser(SELLER);
  proxy = await createFaultProxy(tm.url);
  profiles = mkdtempSync(path.join(tmpdir(), 'meta-lister-resend-'));
  browsers = new BrowserSupervisor(profiles, { headless: true, guard: new UnsafeDevelopmentProfileGuard() });
  await browsers.context(ACCOUNT_ID, { provision: true }); // this setup plays the enrollment step
  await fixtureSignIn(await browsers.page(ACCOUNT_ID), proxy.url, SELLER.username, SELLER.password);
});

afterAll(async () => {
  evidence?.writeSummary(['Adapter-level browser resend measurement (P1). External system: testmarket only.']);
  await browsers?.closeAll();
  await proxy?.close();
  await tm?.close();
  if (profiles) rmSync(profiles, { recursive: true, force: true });
});

describe('browser resend of a cut listing form, adapter level', () => {
  it('our adapter loads the form once and sends it once; testmarket counts what reached it', async () => {
    const account: AccountTarget = { account_id: ACCOUNT_ID, platform: 'testmarket', platform_base_url: proxy.url, expected_handle: SELLER.username };
    const ctx: AdapterContext = { page: await browsers.page(ACCOUNT_ID), account, photoBytes: async () => PHOTO };
    // The same reads the executor makes before a create, so the form goes out over connections the browser already used.
    expect(await testmarketAdapter.checkSession(ctx)).toBe('LOGGED_IN');
    expect(await testmarketAdapter.findListing(ctx, PKG)).toBeNull();

    let formLoads = 0;
    let pageSubmits = 0;
    const onRequest = (request: Request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === 'GET' && pathname === '/listings/new') formLoads++;
      if (request.method() === 'POST' && pathname === '/listings') pageSubmits++;
    };
    ctx.page.on('request', onRequest);
    proxy.add({ method: 'POST', path: /^\/listings$/, mode: 'drop_after_upstream', times: 1 });
    let actError: string | null = null;
    try {
      await testmarketAdapter.createListing(ctx, PKG);
    } catch (err) {
      actError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    ctx.page.off('request', onRequest);
    proxy.clear();

    const applied = tm.store.snapshot().listings.filter((l) => l.vin === PKG.vin).length;
    const hits = proxy.hits();
    evidence.record('browser-resend.measured', { form_loads: formLoads, page_submits: pageSubmits, listings_applied: applied, act_error: actError, proxy_hits: hits });
    evidence.gate('E-browser-resend-adapter', 'Create reply cut at the adapter level: exactly one listing (FAIL = the browser sent the form again by itself)', applied === 1, {
      form_loads: formLoads,
      page_submits: pageSubmits,
      listings_applied: applied,
    });

    expect(hits).toEqual([{ method: 'POST', path: '/listings', mode: 'drop_after_upstream' }]); // the cut happened, once
    expect(formLoads).toBe(1); // our adapter started the create once
    expect(pageSubmits).toBe(1); // and sent the form once
    expect([1, 2]).toContain(applied);
  }, 60_000);
});
