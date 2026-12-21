import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { createStructuredSource, stopsTheRun, toExtractionError } from '../src/cloud/inventory/extract/index.js';
import { createSafeFetcher, FetchError, type FetchErrorCode, type FetchSource, type SafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { missing, observed, type InventorySource } from '../src/cloud/inventory/model.js';
import { vinCheckDigit } from '../src/cloud/inventory/normalize/index.js';
import { createInventoryScheduler, runInventorySync, setSourceSyncRules, SYNC_RULE_DEFAULTS, syncRulesOf, type SyncOptions, type SyncResult } from '../src/cloud/inventory/sync/index.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { buildListingPackage, createVehicle, updateVehicle } from '../src/cloud/services/vehicles.js';
import { RUN_ERROR_WORDS, ISSUE_WORDS } from '../src/cloud/dashboard/inventory-words.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * Inventory sprint, workstream D: what the sync engine must never do (take cars offline on a half-read or suspicious
 * run), photo pacing, the vehicle page address, and collection through the dealership box. Same synthetic
 * ridgeline-motors fixture and fake clock as cloud.inventory-sync.test.ts; the box is a fake fetcher. Nothing here
 * talks to a real box, a real dealership website or Facebook.
 */

const FIXTURE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const HOST = 'www.ridgeline-motors.test';
const START = Date.parse('2026-12-01T09:00:00.000Z');
const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';
const HOUR = 3_600_000;
const MINUTE = 60_000;

const V = {
  outback: '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
  tacoma: '/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/',
  rogue: '/inventory/used-2018-nissan-rogue-sv-5N1AT2MV7JC812345/',
  cx5: '/inventory/used-2021-mazda-cx-5-touring-JM3KFBCM1M0412345/',
  equinox: '/inventory/certified-2020-chevrolet-equinox-lt-2GNAXUEV0L6123456/',
  crv: '/inventory/used-2020-honda-cr-v-ex-7FARW2H5XLE012345/',
  crvAgain: '/vehicles/2020-honda-cr-v-ex-awd.html',
  f150: '/inventory/new-2024-ford-f-150-xlt-1FTFW1E85RFA12345/',
};
const VIN = {
  outback: '4S4BSANC6K3212345',
  tacoma: '3TMCZ5AN1NM412345',
  cx5: 'JM3KFBCM1M0412345',
  equinox: '2GNAXUEV0L6123456',
  crv: '7FARW2H5XLE012345',
  f150: '1FTFW1E85RFA12345',
};
/** Four complete records and the new F-150, which the site lists without a mileage (a vehicle since migration 0039). */
const IMPORTED = [VIN.outback, VIN.cx5, VIN.equinox, VIN.crv, VIN.f150].sort();
const SOLD_OUT = ['"availability": "https://schema.org/InStock"', '"availability": "https://schema.org/SoldOut"'] as const;

class FakeClock {
  t = START;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

let t: TestCloud;
let dealerCounter = 0;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
});
beforeAll(async () => {
  t = await openTestCloud();
});
afterAll(async () => {
  await t.close();
});

function photoBody(stock: string, n: number): string {
  return `synthetic photo ${stock}/${n}`;
}
function servePhotos(site: DealerSite): void {
  for (let i = 1; i <= 9; i++) {
    for (let n = 1; n <= 9; n++) site.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, photoBody(`RM100${i}`, n), 'image/jpeg');
  }
}
function fixtureFile(pagePath: string): string {
  const rel = pagePath.endsWith('/') ? path.join(pagePath, 'index.html') : pagePath;
  return readFileSync(path.join(FIXTURE, 'site', rel), 'utf8');
}
/** Serves a fixture page with an edit. The edit must change the page, so a typo in a test cannot pass silently. */
function editPage(site: DealerSite, pagePath: string, edit: (html: string) => string): void {
  const before = fixtureFile(pagePath);
  const after = edit(before);
  if (after === before) throw new Error(`editPage: the edit did not change ${pagePath}`);
  site.replacePage(pagePath, after);
}
const swap = (from: string, to: string) => (html: string) => html.split(from).join(to);
function validVin(prefix: string): string {
  return prefix.slice(0, 8) + vinCheckDigit(prefix)! + prefix.slice(9);
}

const SITEMAPS = ['/sitemaps/inventory.xml', '/sitemaps/pages.xml'];
const removed = new WeakMap<DealerSite, Set<string>>();
/** Takes detail pages out of the sitemaps (the way a dealer site drops a sold car), or puts them back. */
function setListed(site: DealerSite, pagePaths: string[], listed: boolean): void {
  const gone = removed.get(site) ?? new Set<string>();
  for (const p of pagePaths) (listed ? gone.delete(p) : gone.add(p));
  removed.set(site, gone);
  for (const map of SITEMAPS) {
    const lines = fixtureFile(map)
      .split('\n')
      .filter((line) => ![...gone].some((p) => line.includes(`{{origin}}${p}</loc>`)));
    site.replacePage(map, lines.join('\n'), 'application/xml; charset=utf-8');
  }
}

interface Env {
  site: DealerSite;
  clock: FakeClock;
  fetcher: SafeFetcher;
  dealershipId: string;
  sourceId: string;
  sync(options?: Partial<SyncOptions>): Promise<SyncResult>;
}

function newFetcher(clock: FakeClock): SafeFetcher {
  return createSafeFetcher({
    contactUrl: 'https://dreidas.example/inventory-bot',
    resolver: dnsStub({ [HOST]: ['127.0.0.1'] }).resolve,
    clock,
    allowLoopbackForTests: LOOPBACK_FOR_TESTS,
    totalTimeoutMs: 2000,
  });
}

async function setup(tc: TestCloud = t): Promise<Env> {
  const dealershipId = (await createDealership(tc.cloud, tc.tenantId, `Ridgeline Integrity ${++dealerCounter}`))['dealership_id'] as string;
  const site = await serveDealerSite(FIXTURE, { host: HOST });
  cleanups.push(() => site.close());
  servePhotos(site);
  const clock = new FakeClock();
  const fetcher = newFetcher(clock);
  const source = await createInventorySource(
    tc.cloud,
    tc.admin,
    { dealershipId, kind: 'website_structured', name: 'Ridgeline website', baseUrl: `${site.origin}/`, authorizationNote: NOTE, config: { minDelayMs: 250 } },
    { allowTestHosts: true },
  );
  const sourceId = source['source_id'] as string;
  return { site, clock, fetcher, dealershipId, sourceId, sync: (o = {}) => runInventorySync(tc.cloud, sourceId, 'MANUAL', { fetcher, clock, ...o }) };
}

const db = () => t.cloud.db;
async function vehicles(dealershipId: string): Promise<Row[]> {
  return db().query('SELECT * FROM vehicles WHERE dealership_id = $1 ORDER BY vin', [dealershipId]);
}
async function vehicleByVin(dealershipId: string, vin: string): Promise<Row> {
  const rows = await db().query('SELECT * FROM vehicles WHERE dealership_id = $1 AND vin = $2', [dealershipId, vin]);
  expect(rows, `vehicles with VIN ${vin}`).toHaveLength(1);
  return rows[0]!;
}
async function changes(vehicleId: string): Promise<Row[]> {
  return db().query('SELECT * FROM vehicle_changes WHERE vehicle_id = $1 ORDER BY at, to_version, change_id', [vehicleId]);
}
async function stateOf(vehicleId: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_vehicle_state WHERE vehicle_id = $1', [vehicleId]))!;
}
async function photoCount(vehicleId: string): Promise<number> {
  return Number((await db().one('SELECT count(*) AS n FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL', [vehicleId]))!['n']);
}
async function observation(runId: string, key: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_observations WHERE run_id = $1 AND source_key = $2', [runId, key]))!;
}
const issueCodes = (row: Row | undefined) => ((row?.['issues'] ?? []) as { code: string }[]).map((i) => i.code).sort();
async function run(runId: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [runId]))!;
}
async function source(sourceId: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_sources WHERE source_id = $1', [sourceId]))!;
}

// ---------------------------------------------------------------------------------------------------------------

describe('integrity: a car is never taken offline by a half-read or suspicious run', () => {
  it('2a: a page that says SOLD is not applied in an incomplete run; the next complete run applies it', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, swap(...SOLD_OUT));
    env.site.fail(V.equinox, 500);
    env.clock.t += HOUR;
    const partial = await env.sync();
    expect(partial).toMatchObject({ state: 'PARTIAL', complete: false });
    expect(partial.counts.markedGone).toBe(0);
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({ status: 'IN_STOCK', version: 1 });
    expect(await stateOf(outback['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null });
    expect((await changes(outback['vehicle_id'])).map((c) => c['kind'])).toEqual(['CREATED']);
    const obs = await observation(partial.runId, VIN.outback);
    expect(obs['outcome']).not.toBe('GONE');
    expect(obs['issues']).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'SOLD_ON_SOURCE' })]));

    env.site.restore(V.equinox);
    env.clock.t += HOUR;
    const complete = await env.sync();
    expect(complete).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(complete.counts.markedGone).toBe(1);
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'SOLD', version: 2 });
    expect((await stateOf(outback['vehicle_id']))['state']).toBe('GONE');
    expect((await observation(complete.runId, VIN.outback))['outcome']).toBe('GONE');
    const last = (await changes(outback['vehicle_id'])).at(-1)!;
    expect(last).toMatchObject({ kind: 'MARKED_GONE', changes: { status: ['IN_STOCK', 'SOLD'] } });
    expect(last['reason']).toMatch(/shows it SOLD.*goneOnExplicitSold=true/);
  });

  it('2a: a SOLD page is not applied by a run held for mass disappearance either', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, swap(...SOLD_OUT));
    setListed(env.site, [V.cx5, V.equinox, V.crv, V.crvAgain], false);
    env.clock.t += HOUR;
    const held = await env.sync();
    expect(held).toMatchObject({ state: 'PARTIAL', errorCode: 'MASS_DISAPPEARANCE_HOLD' });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'IN_STOCK', version: 1 });
  });

  it('2b: vehicles created in a run do not hide that most known vehicles disappeared', async () => {
    const env = await setup();
    await env.sync();
    // Three of the five known vehicles leave the sitemap while two records become complete vehicles in the same run.
    setListed(env.site, [V.cx5, V.equinox, V.crv, V.crvAgain], false);
    editPage(env.site, V.tacoma, swap('"price": "Call for price"', '"price": "31500"'));
    const rogueVin = validVin('5N1AT2MV7JC812345');
    editPage(env.site, V.rogue, swap('"vehicleIdentificationNumber": "5N1AT2MV7JC812345"', `"vehicleIdentificationNumber": "${rogueVin}"`));
    env.clock.t += HOUR;
    const held = await env.sync();
    expect(held.counts.created).toBe(2);
    expect(held).toMatchObject({ state: 'PARTIAL', complete: true, errorCode: 'MASS_DISAPPEARANCE_HOLD' });
    expect(held.counts).toMatchObject({ previous: 5, markedMissing: 0, markedGone: 0 });
    expect(held.errorDetail).toMatch(/2 of 5/);
    for (const vin of IMPORTED) {
      const v = await vehicleByVin(env.dealershipId, vin);
      expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0 });
    }
  });

  it('2c: more removals in one run than the cap allows are all held (MASS_REMOVAL_HOLD); miss counters do not advance', async () => {
    const env = await setup();
    expect(SYNC_RULE_DEFAULTS).toMatchObject({ maxRemovalsPerRun: 5, maxRemovalPercent: 10 });
    expect(syncRulesOf({ maxRemovalsPerRun: -1, maxRemovalPercent: 400 })).toMatchObject({ maxRemovalsPerRun: 5, maxRemovalPercent: 10 });
    await expect(setSourceSyncRules(t.cloud, t.admin, env.sourceId, { maxRemovalPercent: 101 })).rejects.toMatchObject({ status: 400 });
    // One removal per run at most; a vehicle missing from one complete run is gone at once.
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { maxRemovalsPerRun: 1, maxRemovalPercent: 10, missingRunsForGone: 1, missingHoursForGone: 0 });
    await env.sync();

    editPage(env.site, V.outback, swap(...SOLD_OUT)); // a sold reading
    setListed(env.site, [V.cx5], false); // and a silent disappearance that would be GONE in this run
    env.clock.t += HOUR;
    const held = await env.sync();
    expect(held).toMatchObject({ state: 'PARTIAL', complete: true, errorCode: 'MASS_REMOVAL_HOLD' });
    expect(held.errorDetail).toMatch(/would have removed 2 of 5 cars at once\. Nothing was removed\./);
    expect(held.counts).toMatchObject({ markedGone: 0, markedMissing: 0 });
    for (const vin of IMPORTED) {
      const v = await vehicleByVin(env.dealershipId, vin);
      expect(v).toMatchObject({ status: 'IN_STOCK', version: 1 });
      expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null });
    }
    expect((await source(env.sourceId))['last_error_code']).toBe('MASS_REMOVAL_HOLD');
    expect(issueCodes(await observation(held.runId, VIN.outback))).toContain('SOLD_ON_SOURCE');
    expect(RUN_ERROR_WORDS['MASS_REMOVAL_HOLD']).toMatch(/Nothing was removed/);

    // The same reading again: the hold simply repeats.
    env.clock.t += HOUR;
    expect(await env.sync()).toMatchObject({ state: 'PARTIAL', errorCode: 'MASS_REMOVAL_HOLD' });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'IN_STOCK', version: 1 });

    // The rule is raised: both removals are applied by the next run.
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { maxRemovalsPerRun: 2 });
    env.clock.t += HOUR;
    const applied = await env.sync();
    expect(applied).toMatchObject({ state: 'SUCCEEDED', errorCode: null });
    expect(applied.counts.markedGone).toBe(2);
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'SOLD' });
    expect(await vehicleByVin(env.dealershipId, VIN.cx5)).toMatchObject({ status: 'SOLD' });
  });

  it('2c: the default cap (5 cars, or 10 percent of the present ones) leaves a single removal alone', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, swap(...SOLD_OUT));
    env.clock.t += HOUR;
    expect(await env.sync()).toMatchObject({ state: 'SUCCEEDED' });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'SOLD', version: 2 });
  });
});

// ---------------------------------------------------------------------------------------------------------------

const PAGE_OF: Record<string, string[]> = {
  [VIN.f150]: [V.f150],
  [VIN.outback]: [V.outback],
  [VIN.cx5]: [V.cx5],
  [VIN.equinox]: [V.equinox],
  [VIN.crv]: [V.crv, V.crvAgain],
};

describe('photo pacing', () => {
  it('applies every record\'s facts, fetches photos only while the budget lasts, and continues on later runs with zero-photo vehicles first', async () => {
    const env = await setup();
    expect(SYNC_RULE_DEFAULTS.photoFetchesPerRun).toBe(1500);
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { photoFetchesPerRun: 1 });

    const first = await env.sync();
    // Pacing is not a failure: the run succeeded and every complete record is a vehicle.
    expect(first).toMatchObject({ state: 'SUCCEEDED', complete: true, errorCode: null });
    expect(first.counts).toMatchObject({ created: 5, photosDeferred: 4 });
    let rows = await vehicles(env.dealershipId);
    expect(rows.map((v) => v['vin'])).toEqual(IMPORTED);
    const withPhotos = async () => {
      const out: string[] = [];
      for (const v of await vehicles(env.dealershipId)) if ((await photoCount(v['vehicle_id'])) > 0) out.push(v['vin']);
      return out;
    };
    const afterFirst = await withPhotos();
    expect(afterFirst).toHaveLength(1);
    const a = afterFirst[0]!;
    for (const v of rows) {
      expect(v['version']).toBe(1);
      const obs = await observation(first.runId, v['vin']);
      expect(obs['outcome']).toBe('CREATED');
      if (v['vin'] === a) expect(issueCodes(obs)).not.toContain('PHOTOS_DEFERRED');
      else expect(issueCodes(obs)).toContain('PHOTOS_DEFERRED');
    }
    expect(ISSUE_WORDS['PHOTOS_DEFERRED']).toBeTruthy();
    expect((await source(env.sourceId))['last_error_code']).toBeNull();

    // Second run: A's photo set changed, but a vehicle with no photo at all goes first and takes the budget.
    for (const page of PAGE_OF[a]!) env.site.replacePage(page, fixtureFile(page).split('/1.jpg').join('/9.jpg'));
    const aPhotosBefore = (await db().query('SELECT sha256 FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL ORDER BY position', [(await vehicleByVin(env.dealershipId, a))['vehicle_id']])).map((p) => p['sha256']);
    env.clock.t += HOUR;
    const second = await env.sync();
    expect(second.state).toBe('SUCCEEDED');
    const afterSecond = await withPhotos();
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond).toContain(a);
    expect(issueCodes(await observation(second.runId, a))).toContain('PHOTOS_DEFERRED');
    const aVehicle = await vehicleByVin(env.dealershipId, a);
    expect((await db().query('SELECT sha256 FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL ORDER BY position', [aVehicle['vehicle_id']])).map((p) => p['sha256'])).toEqual(aPhotosBefore);
    // The vehicle that got its first photos now is still version 1 with only its CREATED row: that completes its
    // import, it is not a change.
    const b = afterSecond.find((vin) => vin !== a)!;
    const bVehicle = await vehicleByVin(env.dealershipId, b);
    expect(bVehicle['version']).toBe(1);
    expect((await changes(bVehicle['vehicle_id'])).map((c) => c['kind'])).toEqual(['CREATED']);

    // No limit: the next run finishes all of it.
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { photoFetchesPerRun: 0 });
    env.clock.t += HOUR;
    const third = await env.sync();
    expect(third).toMatchObject({ state: 'SUCCEEDED' });
    expect(third.counts.photosDeferred).toBe(0);
    expect((await withPhotos()).sort()).toEqual(IMPORTED);
    const stock = aVehicle['stock_number'] as string;
    expect((await db().one('SELECT sha256 FROM vehicle_photos WHERE vehicle_id = $1 AND retired_at IS NULL AND position = 0', [aVehicle['vehicle_id']]))!['sha256']).toBe(sha256Hex(photoBody(stock, 9)));
    rows = await vehicles(env.dealershipId);
    // ...and a run after that fetches nothing more.
    const hits = env.site.hits(`/media/inventory/${stock}/9.jpg`);
    env.clock.t += HOUR;
    expect((await env.sync()).counts).toMatchObject({ unchanged: 5, photosDeferred: 0 });
    expect(env.site.hits(`/media/inventory/${stock}/9.jpg`)).toBe(hits);
  });

  /**
   * The real fetcher with every photo request reported just before it is made, so a test can look at the database at
   * that moment, or make the photo fail by throwing.
   */
  function photoWatch(real: SafeFetcher, onPhoto: (url: string, vehicleKey: string, n: number) => Promise<void> | void = () => {}) {
    const photos: { url: string; key: string }[] = [];
    const fetcher: SafeFetcher = {
      startRun(source) {
        const inner = real.startRun(source);
        return {
          fetch: (url, kind) => inner.fetch(url, kind),
          fetchImage: async (url, key) => {
            photos.push({ url, key });
            await onPhoto(url, key, photos.length);
            return inner.fetchImage(url, key);
          },
        };
      },
    };
    /** The vehicles photos were asked for, in order, each once. */
    const order = () => [...new Set(photos.map((p) => p.key))];
    return { fetcher, photos, order };
  }
  const runningRun = async (sourceId: string) => (await db().one(`SELECT * FROM inventory_sync_runs WHERE source_id = $1 AND state = 'RUNNING'`, [sourceId]))!;
  const deferredDetail = (obs: Row) => ((obs['issues'] ?? []) as { code: string; detail?: string }[]).find((i) => i.code === 'PHOTOS_DEFERRED')?.detail ?? '';

  it('facts first: every record is stored, and the run row shows the counts, before the first photo is requested', async () => {
    const env = await setup();
    expect(SYNC_RULE_DEFAULTS).toMatchObject({ photoFetchesPerRun: 1500, photoHostIntervalMs: 500 });
    let atFirstPhoto: Record<string, unknown> | undefined;
    const watch = photoWatch(env.fetcher, async (_url, _key, n) => {
      if (n !== 1) return;
      const live = await runningRun(env.sourceId);
      atFirstPhoto = {
        requests: [...env.site.requests],
        vehicles: (await vehicles(env.dealershipId)).map((v) => [v['vin'], v['version']]),
        unreconciled: Number((await db().one('SELECT count(*) AS n FROM inventory_observations WHERE run_id = $1 AND reconciled_at IS NULL', [live['run_id']]))!['n']),
        deferred: Number((await db().one(`SELECT count(*) AS n FROM inventory_observations WHERE run_id = $1 AND issues @> '[{"code":"PHOTOS_DEFERRED"}]'::jsonb`, [live['run_id']]))!['n']),
        photos: Number((await db().one('SELECT count(*) AS n FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id WHERE v.dealership_id = $1', [env.dealershipId]))!['n']),
        counts: live['counts'],
      };
    });
    const result = await env.sync({ fetcher: watch.fetcher });
    expect(result).toMatchObject({ state: 'SUCCEEDED', complete: true, errorCode: null });
    expect(result.counts).toMatchObject({ created: 5, photosDeferred: 0 });

    // The site saw every page first and then nothing but photos.
    const firstPhoto = env.site.requests.findIndex((r) => r.startsWith('/media/'));
    expect(firstPhoto).toBeGreaterThan(0);
    expect(env.site.requests.slice(0, firstPhoto).some((r) => r.startsWith('/inventory/'))).toBe(true);
    expect(env.site.requests.slice(firstPhoto).filter((r) => !r.startsWith('/media/'))).toEqual([]);
    expect(atFirstPhoto).toBeDefined();
    expect(atFirstPhoto!['requests']).toEqual(env.site.requests.slice(0, firstPhoto));
    // At that moment every complete record was a vehicle (version 1, no photo yet) and every observation was reconciled...
    expect(atFirstPhoto!['vehicles']).toEqual(IMPORTED.map((vin) => [vin, 1]));
    expect(atFirstPhoto!['unreconciled']).toBe(0);
    expect(atFirstPhoto!['photos']).toBe(0);
    expect(atFirstPhoto!['deferred']).toBe(5);
    // ...and the run row, still RUNNING, already said so.
    expect(atFirstPhoto!['counts']).toMatchObject({ records: 10, observations: 9, created: 5, candidates: 3, soldNotImported: 1, seen: 5, photosDeferred: 5 });

    // Phase 2 then gave each vehicle its photos. First photos complete the import: still version 1 with only its
    // CREATED row, and no note is left on any observation.
    for (const v of await vehicles(env.dealershipId)) {
      expect(v['version']).toBe(1);
      expect(await photoCount(v['vehicle_id'])).toBeGreaterThan(0);
      expect((await changes(v['vehicle_id'])).map((c) => [c['kind'], c['run_id']])).toEqual([['CREATED', result.runId]]);
      const obs = await observation(result.runId, v['vin']);
      expect(obs['outcome']).toBe('CREATED');
      expect(issueCodes(obs)).not.toContain('PHOTOS_DEFERRED');
    }
    expect((await run(result.runId))['counts']).toMatchObject({ created: 5, photosDeferred: 0 });
  });

  it('the run-level checks, misses and removals are done before any photo is fetched', async () => {
    const env = await setup();
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { missingRunsForGone: 1, missingHoursForGone: 0 });
    await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    // The Outback leaves the site, and the Tacoma becomes a complete vehicle that needs its photos.
    setListed(env.site, [V.outback], false);
    editPage(env.site, V.tacoma, swap('"price": "Call for price"', '"price": "31500"'));
    env.clock.t += HOUR;
    let atFirstPhoto: unknown;
    const watch = photoWatch(env.fetcher, async (_url, _key, n) => {
      if (n === 1) atFirstPhoto = [(await stateOf(outback['vehicle_id']))['state'], (await vehicleByVin(env.dealershipId, VIN.outback))['status']];
    });
    const second = await env.sync({ fetcher: watch.fetcher });
    expect(second).toMatchObject({ state: 'SUCCEEDED', complete: true });
    expect(second.counts).toMatchObject({ created: 1, markedGone: 1, photosDeferred: 0 });
    expect(watch.order()).toEqual([VIN.tacoma]);
    expect(atFirstPhoto).toEqual(['GONE', 'SOLD']);
  });

  it.each(['BOX_UNAVAILABLE', 'ACCESS_DENIED', 'BLOCKED_BY_SITE'] as const)(
    'a photo failure in phase 2 (%s) leaves a complete run SUCCEEDED: nothing marked, nothing undone, the rest deferred',
    async (code) => {
      const env = await setup();
      let firstKey: string | undefined;
      const watch = photoWatch(env.fetcher, (url, key) => {
        firstKey ??= key;
        // The first vehicle's photos arrive; the second vehicle's first photo is refused.
        if (key !== firstKey) throw new FetchError(code as FetchErrorCode, url, 'the photo host did not answer (test)');
      });
      const result = await env.sync({ fetcher: watch.fetcher });
      expect(result).toMatchObject({ state: 'SUCCEEDED', complete: true, errorCode: null, errorDetail: null });
      expect(result.counts).toMatchObject({ created: 5, markedMissing: 0, markedGone: 0, photosDeferred: 3 });
      // One request to the failing vehicle, then no further photo request in this run.
      const [first, second] = watch.order();
      expect(watch.order()).toHaveLength(2);
      expect(watch.photos.filter((p) => p.key === second)).toHaveLength(1);

      expect(await run(result.runId)).toMatchObject({ state: 'SUCCEEDED', complete: true, error_code: null });
      const s = await source(env.sourceId);
      expect(s['last_error_code']).toBeNull();
      expect(s['last_success_at']).not.toBeNull();
      const rows = await vehicles(env.dealershipId);
      expect(rows.map((v) => v['vin'])).toEqual(IMPORTED);
      for (const v of rows) {
        expect(v).toMatchObject({ status: 'IN_STOCK', version: 1 });
        expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null });
        expect((await photoCount(v['vehicle_id'])) > 0).toBe(v['vin'] === first);
        const obs = await observation(result.runId, v['vin']);
        expect(obs['outcome']).toBe('CREATED');
        if (v['vin'] === first) expect(issueCodes(obs)).toEqual([]);
        else if (v['vin'] === second) {
          // The photo problem is recorded on the vehicle it happened to, as before.
          expect(issueCodes(obs)).toEqual(['PHOTOS_UNAVAILABLE']);
          expect(JSON.stringify(obs['issues'])).toContain(code);
        } else {
          expect(issueCodes(obs)).toContain('PHOTOS_DEFERRED');
          expect(issueCodes(obs)).not.toContain('PHOTOS_UNAVAILABLE');
          expect(deferredDetail(obs)).toContain(`photo fetching stopped earlier in this run (${code})`);
        }
      }

      // The next run fetches what is left.
      env.clock.t += HOUR;
      const next = await env.sync();
      expect(next).toMatchObject({ state: 'SUCCEEDED' });
      expect(next.counts).toMatchObject({ created: 0, updated: 4, unchanged: 1, photosDeferred: 0 });
      for (const v of await vehicles(env.dealershipId)) {
        expect(await photoCount(v['vehicle_id'])).toBeGreaterThan(0);
        // First photos in a later run are still the completion of the import, not a change.
        expect(v['version']).toBe(1);
        expect((await changes(v['vehicle_id'])).map((c) => c['kind'])).toEqual(['CREATED']);
      }
    },
  );

  it('a stop during phase 2 ends the photo work, not the run: it finishes with the verdict its facts earned', async () => {
    const env = await setup();
    const stop = new AbortController();
    let firstKey: string | undefined;
    const watch = photoWatch(env.fetcher, (_url, key) => {
      firstKey ??= key;
      if (key !== firstKey) stop.abort();
    });
    const result = await env.sync({ fetcher: watch.fetcher, signal: stop.signal });
    expect(result).toMatchObject({ state: 'SUCCEEDED', complete: true, errorCode: null });
    expect(result.counts).toMatchObject({ created: 5, photosDeferred: 4 });
    expect((await source(env.sourceId))['last_success_at']).not.toBeNull();
    const [first] = watch.order();
    for (const v of await vehicles(env.dealershipId)) {
      const obs = await observation(result.runId, v['vin']);
      if (v['vin'] === first) expect(issueCodes(obs)).toEqual([]);
      else expect(deferredDetail(obs)).toContain('the run was stopped before these photos were fetched');
    }
    // A stop during phase 1 is still a stopped run.
    const early = await setup();
    const stopEarly = new AbortController();
    const stopped = await early.sync({ signal: stopEarly.signal, hooks: { beforeReconcile: () => stopEarly.abort() } });
    expect(stopped).toMatchObject({ state: 'ABANDONED', errorCode: 'STOPPED' });
  });

  it('the budget is spent in priority order: no photo and a price first, then no photo and no price, then changed photo sets', async () => {
    const env = await setup();
    const firstRun = photoWatch(env.fetcher);
    await env.sync({ fetcher: firstRun.fetcher });
    // A first import has only vehicles without a photo, all with a price: the source's order.
    expect(firstRun.order()).toEqual([VIN.outback, VIN.f150, VIN.cx5, VIN.equinox, VIN.crv]);

    // The first vehicle in the source's order gets a changed photo set; the second, third and fourth lose their stored
    // photos, and the second also has no price (the site says "call for price" from now on).
    editPage(env.site, V.outback, swap('/media/inventory/RM1001/3.jpg', '/media/inventory/RM1001/4.jpg'));
    const strip = [VIN.f150, VIN.cx5, VIN.equinox];
    for (const vin of strip) {
      const id = (await vehicleByVin(env.dealershipId, vin))['vehicle_id'];
      await db().query('UPDATE vehicle_photos SET retired_at = now() WHERE vehicle_id = $1', [id]);
      await db().query(`UPDATE inventory_vehicle_state SET photos_hash = 'lost' WHERE vehicle_id = $1`, [id]);
    }
    await db().query('UPDATE vehicles SET price_cents = 0 WHERE dealership_id = $1 AND vin = $2', [env.dealershipId, VIN.f150]);
    editPage(env.site, V.f150, (html) => html.replace(/"price": "[^"]*"/, '"price": "Call for price"'));

    // Budget for exactly the two listable vehicles: the others wait, in that order of need.
    const perVehicle = async (vin: string) => firstRun.photos.filter((p) => p.key === vin).length;
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { photoFetchesPerRun: (await perVehicle(VIN.cx5)) + (await perVehicle(VIN.equinox)) });
    env.clock.t += HOUR;
    const second = photoWatch(env.fetcher);
    const paced = await env.sync({ fetcher: second.fetcher });
    expect(paced).toMatchObject({ state: 'SUCCEEDED' });
    expect(second.order()).toEqual([VIN.cx5, VIN.equinox]);
    expect(paced.counts).toMatchObject({ updated: 2, unchanged: 3, photosDeferred: 2 });
    for (const vin of [VIN.f150, VIN.outback]) {
      expect(deferredDetail(await observation(paced.runId, vin))).toContain("this run's photo budget is used up (rule photoFetchesPerRun=");
    }
    expect((await vehicleByVin(env.dealershipId, VIN.f150))['price_cents']).toBe(0);

    // No limit: the vehicle without a photo and without a price comes before the changed photo set.
    await setSourceSyncRules(t.cloud, t.admin, env.sourceId, { photoFetchesPerRun: 0 });
    env.clock.t += HOUR;
    const third = photoWatch(env.fetcher);
    expect((await env.sync({ fetcher: third.fetcher })).counts).toMatchObject({ updated: 2, photosDeferred: 0 });
    expect(third.order()).toEqual([VIN.f150, VIN.outback]);
    // Only the changed photo set is a new version; the vehicles that got photos back where they had none are not.
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(2);
    expect((await changes((await vehicleByVin(env.dealershipId, VIN.outback))['vehicle_id'])).at(-1)!['changes']).toHaveProperty('photos');
    for (const vin of [VIN.cx5, VIN.equinox]) expect((await vehicleByVin(env.dealershipId, vin))['version']).toBe(1);
  });

  it('the photo run is started with the source\'s photo-host interval, and only when the source names photo hosts', async () => {
    const env = await setup();
    const started: FetchSource[] = [];
    const spy: SafeFetcher = { startRun: (source) => (started.push(source), env.fetcher.startRun(source)) };
    await env.sync({ fetcher: spy });
    for (const s of started) expect(s.extraHostIntervalMs).toBeUndefined();

    const cdn = await setup();
    await expect(setSourceSyncRules(t.cloud, t.admin, cdn.sourceId, { photoHostIntervalMs: 249 })).rejects.toMatchObject({ status: 400 });
    await expect(setSourceSyncRules(t.cloud, t.admin, cdn.sourceId, { photoHostIntervalMs: 10_001 })).rejects.toMatchObject({ status: 400 });
    expect(syncRulesOf({ photoHostIntervalMs: 5 }).photoHostIntervalMs).toBe(500);
    await setSourceSyncRules(t.cloud, t.admin, cdn.sourceId, { photoHosts: ['photos.ridgeline-cdn.test'], photoHostIntervalMs: 750 });
    started.length = 0;
    await cdn.sync({ fetcher: { startRun: (source) => (started.push(source), cdn.fetcher.startRun(source)) } });
    expect(started).toHaveLength(2); // the pages, then the photos
    expect(started[0]!.extraHostIntervalMs).toBeUndefined();
    expect(started[1]).toMatchObject({ extraHosts: ['photos.ridgeline-cdn.test'], extraHostIntervalMs: 750 });
  });
});

// ---------------------------------------------------------------------------------------------------------------

/** The real structured adapter with each record's page address rewritten by the test (the fixture site is plain http). */
function withPageUrls(rewrite: (vin: string | null, url: string | null) => string | null): { website_structured: InventorySource<unknown> } {
  const real = createStructuredSource() as InventorySource<unknown>;
  return {
    website_structured: {
      ...real,
      validateConfig: (raw) => real.validateConfig(raw),
      run: async (ctx) => {
        const result = await real.run(ctx);
        for (const record of result.vehicles) {
          const next = rewrite(record.vehicle.vin.value, record.vehicle.sourceUrl.value);
          record.vehicle.sourceUrl = next === null ? missing() : observed(next);
        }
        return result;
      },
    },
  };
}
const httpsPage = (suffix = '') => (_vin: string | null, url: string | null) => (url === null ? null : `https://${HOST}${new URL(url).pathname}${suffix}`);

describe('the vehicle page address (vehicles.source_url)', () => {
  it('is written by the sync on create and on change, with a version bump and a change row', async () => {
    const env = await setup();
    const first = await env.sync({ adapters: withPageUrls(httpsPage()) });
    expect(first.state).toBe('SUCCEEDED');
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({ source_url: `https://${HOST}${V.outback}`, source_url_set_by: 'SYNC', version: 1 });
    expect((await changes(outback['vehicle_id']))[0]!['changes']['source_url']).toEqual([null, `https://${HOST}${V.outback}`]);
    const pkg = await buildListingPackage(db(), outback, 'lst_page_address');
    expect(pkg.source_url).toBe(`https://${HOST}${V.outback}`);

    // The same address again changes nothing.
    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls(httpsPage()) });
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(1);

    // The site moves the page: one bump, one change row with the old and the new address.
    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls(httpsPage('?ref=moved')) });
    const moved = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(moved).toMatchObject({ source_url: `https://${HOST}${V.outback}?ref=moved`, source_url_set_by: 'SYNC', version: 2 });
    const last = (await changes(outback['vehicle_id'])).at(-1)!;
    expect(last).toMatchObject({ kind: 'UPDATED', from_version: 1, to_version: 2, changes: { source_url: [`https://${HOST}${V.outback}`, `https://${HOST}${V.outback}?ref=moved`] } });
  });

  it('ignores an http address, an address on another host, one with credentials or a fragment, and never clears a stored one', async () => {
    const env = await setup();
    // The fixture's own addresses are http: nothing is stored.
    await env.sync();
    for (const v of await vehicles(env.dealershipId)) expect(v).toMatchObject({ source_url: null, source_url_set_by: null, version: 1 });

    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls(httpsPage()) });
    const stored = `https://${HOST}${V.outback}`;
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ source_url: stored, source_url_set_by: 'SYNC', version: 2 });

    const bad: Record<string, string | null> = {
      [VIN.outback]: 'https://other-dealer.example/inventory/outback/',
      [VIN.cx5]: `https://user:secret@${HOST}${V.cx5}`,
      [VIN.equinox]: `https://${HOST}${V.equinox}#photos`,
      [VIN.crv]: null,
    };
    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls((vin, url) => (vin !== null && vin in bad ? bad[vin]! : url)) });
    for (const [vin, pagePath] of [[VIN.outback, V.outback], [VIN.cx5, V.cx5], [VIN.equinox, V.equinox]] as const) {
      expect(await vehicleByVin(env.dealershipId, vin)).toMatchObject({ source_url: `https://${HOST}${pagePath}`, source_url_set_by: 'SYNC', version: 2 });
    }
    const crv = await vehicleByVin(env.dealershipId, VIN.crv);
    expect(crv['source_url']).toMatch(new RegExp(`^https://${HOST}/`));
    expect(crv['version']).toBe(2);
  });

  it('never overwrites an address staff set; an address staff cleared may be filled in again', async () => {
    const env = await setup();
    await env.sync({ adapters: withPageUrls(httpsPage()) });
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    const staffUrl = 'https://www.ridgeline-motors.example/staff-picked-page/';
    const edited = await updateVehicle(t.cloud, t.admin, outback['vehicle_id'], { sourceUrl: staffUrl });
    expect(edited).toMatchObject({ source_url: staffUrl, source_url_set_by: 'STAFF', version: 2 });

    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls(httpsPage('?v=2')) });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ source_url: staffUrl, source_url_set_by: 'STAFF', version: 2 });
    // A vehicle staff did not touch follows the site.
    expect(await vehicleByVin(env.dealershipId, VIN.cx5)).toMatchObject({ source_url: `https://${HOST}${V.cx5}?v=2`, source_url_set_by: 'SYNC' });

    // A row from before source_url_set_by existed: its address was set by a person, so it is kept as well.
    const cx5 = await vehicleByVin(env.dealershipId, VIN.cx5);
    await db().query(`UPDATE vehicles SET source_url = 'https://legacy.example/cx5', source_url_set_by = NULL WHERE vehicle_id = $1`, [cx5['vehicle_id']]);
    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls(httpsPage('?v=3')) });
    expect(await vehicleByVin(env.dealershipId, VIN.cx5)).toMatchObject({ source_url: 'https://legacy.example/cx5', source_url_set_by: null });

    // Staff clear theirs: the next run writes the site's address.
    const cleared = await updateVehicle(t.cloud, t.admin, outback['vehicle_id'], { sourceUrl: null });
    expect(cleared).toMatchObject({ source_url: null, source_url_set_by: null });
    env.clock.t += HOUR;
    await env.sync({ adapters: withPageUrls(httpsPage('?v=3')) });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ source_url: `https://${HOST}${V.outback}?v=3`, source_url_set_by: 'SYNC' });
  });

  it('a vehicle staff create with an address is theirs (STAFF) and stays theirs when the sync links it', async () => {
    const env = await setup();
    const manual = await createVehicle(t.cloud, t.admin, {
      dealershipId: env.dealershipId,
      vin: VIN.outback,
      stockNumber: 'RM1001',
      year: 2019,
      make: 'Subaru',
      model: 'Outback',
      trim: '2.5i Premium',
      mileage: 41_250,
      priceCents: 2_499_500,
      photos: [],
      sourceUrl: 'https://www.ridgeline-motors.example/typed-by-staff/',
    });
    expect(manual).toMatchObject({ source_url_set_by: 'STAFF' });
    const result = await env.sync({ adapters: withPageUrls(httpsPage()) });
    expect(result.counts.linked).toBe(1);
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ source_url: 'https://www.ridgeline-motors.example/typed-by-staff/', source_url_set_by: 'STAFF' });
  });
});

// ---------------------------------------------------------------------------------------------------------------

/** A fetcher that records what each run was started with, and can stand in for a box that does not answer. */
function boxFetcher(real: SafeFetcher, box: { down: () => FetchErrorCode | null; after?: number }) {
  const started: FetchSource[] = [];
  const attempts: string[] = [];
  let answered = 0;
  const fetcher: SafeFetcher = {
    startRun(source) {
      started.push(source);
      // The fake stands in for the box: the real fetcher behind it reads the fixture site itself, so `via` stops here.
      const { via: _via, ...direct } = source;
      const run = real.startRun(direct);
      const through = async <T>(url: string, go: () => Promise<T>): Promise<T> => {
        const code = source.via && answered >= (box.after ?? 0) ? box.down() : null;
        attempts.push(url);
        if (code) throw new FetchError(code, url, 'the box did not answer (test)');
        answered += 1;
        return go();
      };
      return {
        fetch: (url, kind) => through(url, () => run.fetch(url, kind)),
        fetchImage: (url, key) => through(url, () => run.fetchImage(url, key)),
      };
    },
  };
  return { fetcher, started, attempts };
}

async function useBox(tc: TestCloud, env: Env): Promise<string> {
  const { device } = await pairTestDevice(tc, env.dealershipId);
  await tc.cloud.db.query(`UPDATE inventory_sources SET collector = 'BOX', collector_device_id = $2 WHERE source_id = $1`, [env.sourceId, device.deviceId]);
  return device.deviceId;
}

describe('collection through the dealership box', () => {
  it('sends the page run and the photo run through the source\'s box', async () => {
    const env = await setup();
    const deviceId = await useBox(t, env);
    const box = boxFetcher(env.fetcher, { down: () => null });
    const result = await env.sync({ fetcher: box.fetcher });
    expect(result.state).toBe('SUCCEEDED');
    expect(box.started).toHaveLength(2); // the pages, then the photos
    for (const started of box.started) expect(started.via).toEqual({ deviceId });

    // A cloud source is never sent through a box.
    const cloudEnv = await setup();
    const plain = boxFetcher(cloudEnv.fetcher, { down: () => null });
    await cloudEnv.sync({ fetcher: plain.fetcher });
    expect(plain.started.length).toBeGreaterThan(0);
    for (const started of plain.started) expect(started.via).toBeUndefined();
  });

  it('a BOX source with no box assigned fails as BOX_NOT_ASSIGNED before any fetch', async () => {
    const env = await setup();
    await db().query(`UPDATE inventory_sources SET collector = 'BOX', collector_device_id = NULL WHERE source_id = $1`, [env.sourceId]);
    const box = boxFetcher(env.fetcher, { down: () => null });
    const result = await env.sync({ fetcher: box.fetcher });
    expect(result).toMatchObject({ state: 'FAILED', complete: false, errorCode: 'BOX_NOT_ASSIGNED' });
    expect(box.started).toHaveLength(0);
    expect(box.attempts).toHaveLength(0);
    expect(await vehicles(env.dealershipId)).toHaveLength(0);
    expect((await source(env.sourceId))['last_error_code']).toBe('BOX_NOT_ASSIGNED');
    expect(RUN_ERROR_WORDS['BOX_NOT_ASSIGNED']).toBeTruthy();
  });

  it.each(['BOX_UNAVAILABLE', 'BOX_TIMEOUT', 'CLOUD_FETCH_NOT_CONFIGURED'] as const)('%s stops the run at the first request and is the run\'s error code', async (code) => {
    const env = await setup();
    await env.sync();
    await useBox(t, env);
    const box = boxFetcher(env.fetcher, { down: () => code as FetchErrorCode });
    env.clock.t += HOUR;
    const result = await env.sync({ fetcher: box.fetcher });
    expect(result).toMatchObject({ state: 'FAILED', complete: false, errorCode: code });
    // One request, then nothing more: the run does not wait for the box once per page.
    expect(box.attempts).toHaveLength(1);
    expect(result.errorDetail).toMatch(/box|not set up to read websites/);
    expect(result.counts).toMatchObject({ markedMissing: 0, markedGone: 0 });
    for (const v of await vehicles(env.dealershipId)) {
      expect(v).toMatchObject({ status: 'IN_STOCK', version: 1 });
      expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0 });
    }
    expect((await source(env.sourceId))['last_error_code']).toBe(code);
    expect((await run(result.runId))['error_detail']).toContain(code);
    expect(RUN_ERROR_WORDS[code]).toMatch(/Inventory is unchanged|No car was marked missing/);
  });

  it('a box that stops answering in the middle of a run makes it PARTIAL: nothing more is requested, nothing is marked missing', async () => {
    const env = await setup();
    await env.sync();
    await useBox(t, env);
    // The box answers the first six requests of the run, then goes quiet.
    const box = boxFetcher(env.fetcher, { down: () => 'BOX_TIMEOUT' as FetchErrorCode, after: 6 });
    env.clock.t += HOUR;
    const result = await env.sync({ fetcher: box.fetcher });
    expect(result).toMatchObject({ complete: false, errorCode: 'BOX_TIMEOUT' });
    expect(['PARTIAL', 'FAILED']).toContain(result.state);
    expect(box.attempts).toHaveLength(7);
    expect(result.counts).toMatchObject({ markedMissing: 0, markedGone: 0 });
    for (const v of await vehicles(env.dealershipId)) expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0 });
  });

  it('maps the three codes by name and makes each stop the run', () => {
    for (const code of ['BOX_UNAVAILABLE', 'BOX_TIMEOUT', 'CLOUD_FETCH_NOT_CONFIGURED']) {
      const cause = new FetchError(code as FetchErrorCode, 'https://dealer.example/inventory', 'raw detail');
      const error = toExtractionError(cause, 'https://dealer.example/inventory');
      expect(error.code).toBe('FETCH_FAILED');
      expect(error.detail).toMatch(new RegExp(`^${code}: `));
      expect(stopsTheRun(error, cause)).toBe(true);
      // The adapter may only have the extraction error left: it still stops.
      expect(stopsTheRun(error)).toBe(true);
    }
    const ordinary = new FetchError('TIMEOUT', 'https://dealer.example/x', 'slow');
    expect(stopsTheRun(toExtractionError(ordinary, 'https://dealer.example/x'), ordinary)).toBe(false);
  });
});

describe('scheduler: a box that does not answer', () => {
  let own: TestCloud;
  beforeAll(async () => {
    own = await openTestCloud();
  });
  afterAll(async () => {
    await own.close();
  });

  it('ends the run FAILED at once, lets the next source run, and retries after 5, 15 and 60 minutes instead of every tick', async () => {
    const boxed = await setup(own);
    const other = await setup(own);
    await useBox(own, boxed);
    const clock = boxed.clock;
    let boxDown = true;
    const box = boxFetcher(newFetcher(clock), { down: () => (boxDown ? ('BOX_UNAVAILABLE' as FetchErrorCode) : null) });
    const scheduler = createInventoryScheduler({ cloud: own.cloud, fetcher: box.fetcher, clock, concurrency: 1, jitterMs: 0 });
    cleanups.push(() => scheduler.close());
    const runOf = async (runId: string) => (await own.cloud.db.one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [runId]))!;
    const lastEnd = async () =>
      new Date((await own.cloud.db.one('SELECT finished_at FROM inventory_sync_runs WHERE source_id = $1 ORDER BY started_at DESC, run_id DESC LIMIT 1', [boxed.sourceId]))!['finished_at']).getTime();

    // The boxed source is the older one: it runs first, fails on its first request, and does not hold the other up.
    const first = await scheduler.tick();
    expect(first).toHaveLength(1);
    await scheduler.idle();
    expect(await runOf(first[0]!)).toMatchObject({ source_id: boxed.sourceId, state: 'FAILED', error_code: 'BOX_UNAVAILABLE' });
    expect(box.attempts).toHaveLength(1);
    const second = await scheduler.tick();
    expect(second).toHaveLength(1);
    await scheduler.idle();
    expect(await runOf(second[0]!)).toMatchObject({ source_id: other.sourceId, state: 'SUCCEEDED' });

    // Not at every tick: 5 minutes after the failed run ended, then 15, then 60, then 60 again.
    expect(await scheduler.tick()).toEqual([]);
    for (const minutes of [5, 15, 60, 60]) {
      const ended = await lastEnd();
      clock.t = ended + minutes * MINUTE - 1000;
      expect(await scheduler.tick(), `before ${minutes} minutes`).toEqual([]);
      clock.t = ended + minutes * MINUTE;
      const retry = await scheduler.tick();
      expect(retry, `after ${minutes} minutes`).toHaveLength(1);
      await scheduler.idle();
      expect(await runOf(retry[0]!)).toMatchObject({ source_id: boxed.sourceId, state: 'FAILED', error_code: 'BOX_UNAVAILABLE', trigger: 'SCHEDULED' });
    }

    // The box is back: the next retry succeeds and the source is on its ordinary schedule again.
    boxDown = false;
    clock.t = (await lastEnd()) + 60 * MINUTE;
    const back = await scheduler.tick();
    expect(back).toHaveLength(1);
    await scheduler.idle();
    expect(await runOf(back[0]!)).toMatchObject({ source_id: boxed.sourceId, state: 'SUCCEEDED' });
    expect(await scheduler.tick()).toEqual([]);
  });
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
