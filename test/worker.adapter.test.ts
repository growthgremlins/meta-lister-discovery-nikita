import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import type { AccountTarget, ListingPackage } from '../src/shared/protocol.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { adapterFor, GateNotPassedError } from '../src/worker/adapters/registry.js';
import { testmarketAdapter } from '../src/worker/adapters/testmarket.js';
import { ActionNotConfirmedError, AddressNotApprovedError, listingMatches, type AdapterContext } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { fixtureSignIn } from './helpers/enroll.js';
import { createFaultProxy } from './helpers/fault-proxy.js';
import { solidPng } from './helpers/png.js';

const CONTROL = 'adapter-test-control-token';
let tm: TestmarketServer;
let browsers: BrowserSupervisor;
let profiles: string;
const photo = solidPng(16, 12, [30, 160, 90]);

const account = (handle = 'sam.seller'): AccountTarget => ({
  account_id: 'acc_adapter1',
  platform: 'testmarket',
  platform_base_url: tm.url,
  expected_handle: handle,
});

async function ctx(target = account()): Promise<AdapterContext> {
  return { page: await browsers.page(target.account_id), account: target, photoBytes: async () => photo };
}

const pkg = (overrides: Partial<ListingPackage> = {}): ListingPackage => ({
  listing_id: 'lst_adapter1',
  vehicle_id: 'veh_adapter1',
  vehicle_version: 1,
  vin: '1M8GDM9AXKP042788',
  stock_number: 'T5001',
  year: 2021,
  make: 'Toyota',
  model: 'Camry',
  trim: 'SE',
  mileage: 42115,
  price_usd: 23995,
  title: '2021 Toyota Camry SE',
  description: 'One owner.\n\nMileage: 42,115\nVIN: 1M8GDM9AXKP042788',
  photos: [{ photo_id: 'pho_1', sha256: sha256Hex(photo), content_type: 'image/png' }],
  ...overrides,
});

async function control(pathname: string, body: unknown) {
  const res = await fetch(tm.url + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-control-token': CONTROL },
    body: JSON.stringify(body),
  });
  return res.json() as Promise<Record<string, string>>;
}

beforeAll(async () => {
  tm = await createTestmarketServer({ controlToken: CONTROL });
  tm.store.createUser({ username: 'sam.seller', password: 'pw-sam-adapter' });
  profiles = mkdtempSync(path.join(tmpdir(), 'meta-lister-profiles-'));
  browsers = new BrowserSupervisor(profiles, { headless: true, guard: new UnsafeDevelopmentProfileGuard() });
  mkdirSync(path.join(profiles, 'acc_adapter1'), { mode: 0o700 }); // provisioned, as enrollment would
});

afterAll(async () => {
  await browsers.closeAll();
  await tm.close();
  rmSync(profiles, { recursive: true, force: true });
});

describe('testmarket adapter: session', () => {
  it('reports LOGGED_OUT before sign-in, LOGGED_IN after, and WRONG_ACCOUNT for a different expected handle', async () => {
    expect(await testmarketAdapter.checkSession(await ctx())).toBe('LOGGED_OUT');
    await fixtureSignIn(await browsers.page('acc_adapter1'), tm.url, 'sam.seller', 'pw-sam-adapter');
    expect(await testmarketAdapter.checkSession(await ctx())).toBe('LOGGED_IN');
    expect(await testmarketAdapter.checkSession(await ctx(account('someone.else')))).toBe('WRONG_ACCOUNT');
  });

  it('keeps the session after the browser is closed and reopened, because the profile lives on disk', async () => {
    await browsers.close('acc_adapter1');
    expect(browsers.state('acc_adapter1')).toBe('STOPPED');
    expect(await testmarketAdapter.checkSession(await ctx())).toBe('LOGGED_IN');
    expect(statSync(path.join(profiles, 'acc_adapter1')).isDirectory()).toBe(true);
  });

  it('reports CHALLENGED while the platform shows a security check, and never tries to get past it', async () => {
    await control('/__control/users/sam.seller/challenge', { on: true });
    expect(await testmarketAdapter.checkSession(await ctx())).toBe('CHALLENGED');
    await control('/__control/users/sam.seller/challenge', { on: false });
    expect(await testmarketAdapter.checkSession(await ctx())).toBe('LOGGED_IN');
  });
});

describe('testmarket adapter: listings', () => {
  let externalId: string;

  it('creates a listing with its photos and finds it again with matching content', async () => {
    const c = await ctx();
    expect(await testmarketAdapter.findListing(c, pkg())).toBeNull();
    await testmarketAdapter.createListing(c, pkg());
    const found = await testmarketAdapter.findListing(c, pkg());
    expect(found).not.toBeNull();
    expect(found!.external_listing_id).toMatch(/^tml_/);
    expect(found!.fields.photo_sha256s).toEqual([sha256Hex(photo)]);
    expect(listingMatches(found!, pkg())).toEqual({ matches: true, diffs: [] });
    expect(listingMatches(found!, pkg({ price_usd: 1 })).diffs).toEqual(['price_usd']);
    externalId = found!.external_listing_id;
  });

  it('updates and then retires that listing, reading back the new state each time', async () => {
    const c = await ctx();
    const changed = pkg({ vehicle_version: 2, price_usd: 22995 });
    await testmarketAdapter.updateListing(c, externalId, changed);
    const updated = await testmarketAdapter.getListing(c, externalId);
    expect(listingMatches(updated!, changed).matches).toBe(true);
    expect(updated!.fields.photo_sha256s).toEqual([sha256Hex(photo)]);

    await testmarketAdapter.retireListing(c, externalId);
    expect((await testmarketAdapter.getListing(c, externalId))?.status).toBe('SOLD');
    expect(await testmarketAdapter.findListing(c, pkg())).toBeNull(); // only active listings count as published
  });
});

describe('testmarket adapter: a create whose reply was cut', () => {
  it('lets the separate read right after it find the listing: the browser error page must not interrupt that read', async () => {
    const proxy = await createFaultProxy(tm.url);
    try {
      const c = await ctx({ ...account(), platform_base_url: proxy.url });
      const cut = pkg({ listing_id: 'lst_adapter_cut', vin: '1HGCM82633A004352', stock_number: 'T5002', title: '2020 Honda Accord EX' });
      // Same two rules as the fault suite's S1: testmarket applies the create but its reply is cut, and any browser
      // resend of the POST is thrown away, so exactly one create reaches testmarket.
      proxy.add({ method: 'POST', path: /^\/listings$/, mode: 'drop_after_upstream', times: 1 });
      proxy.add({ method: 'POST', path: /^\/listings$/, mode: 'drop_before_upstream', times: 50 });
      await expect(testmarketAdapter.createListing(c, cut)).rejects.toThrow(ActionNotConfirmedError);
      const found = await testmarketAdapter.findListing(c, cut);
      expect(found?.fields.vin).toBe(cut.vin);
      expect(proxy.hits()[0]).toMatchObject({ method: 'POST', path: '/listings', mode: 'drop_after_upstream' });
    } finally {
      await proxy.close();
    }
  }, 60_000);
});

describe('testmarket adapter: web address rule', () => {
  // Reserved names that never resolve: even before the guard exists (the red run), no request reaches a real site.
  it('refuses an account whose web address is not our own test app, without navigating', async () => {
    for (const address of ['https://example.invalid', 'https://wrong-site.invalid/marketplace']) {
      const c = await ctx({ ...account(), platform_base_url: address });
      const before = c.page.url();
      const err = await testmarketAdapter.checkSession(c).catch((e: unknown) => e);
      expect(err, address).toBeInstanceOf(AddressNotApprovedError);
      expect((err as Error).message, address).toMatch(/must be our own test app/);
      await expect(testmarketAdapter.findListing(c, pkg()), address).rejects.toThrow(/must be our own test app/);
      expect(c.page.url(), address).toBe(before);
    }
  });
});

describe('testmarket adapter: inbox', () => {
  it('reads a buyer thread and sends a reply it can find again', async () => {
    const c = await ctx();
    await testmarketAdapter.createListing(c, pkg({ stock_number: 'T5002' }));
    const listing = (await testmarketAdapter.findListing(c, pkg({ stock_number: 'T5002' })))!;
    const sent = await control('/__control/buyer-message', { listingId: listing.external_listing_id, buyerName: 'Jordan Buyer', body: 'Still available?' });

    const threads = await testmarketAdapter.readInbox(c);
    const thread = threads.find((t) => t.external_thread_id === sent['threadId'])!;
    expect(thread).toMatchObject({ external_listing_id: listing.external_listing_id, buyer_handle: 'Jordan Buyer' });
    expect(thread.messages).toEqual([expect.objectContaining({ external_message_id: sent['messageId'], direction: 'IN', body: 'Still available?' })]);

    expect(await testmarketAdapter.findReply(c, thread.external_thread_id, sent['messageId']!, 'Yes it is.')).toBeNull();
    await testmarketAdapter.sendReply(c, thread.external_thread_id, 'Yes it is.');
    expect(await testmarketAdapter.findReply(c, thread.external_thread_id, sent['messageId']!, 'Yes it is.')).toMatchObject({
      external_message_id: expect.stringMatching(/^tmm_/),
    });
  });
});

describe('external gate and boundaries', () => {
  it('refuses platforms whose external feasibility gate has not passed', () => {
    expect(() => adapterFor('facebook_marketplace')).toThrow(GateNotPassedError);
    expect(adapterFor('testmarket')).toBe(testmarketAdapter);
  });

  it('never calls the testmarket control API from worker code', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts')) files.push(full);
      }
    };
    walk(path.resolve('src/worker'));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) expect(readFileSync(file, 'utf8'), file).not.toContain('__control');
  });
});
