import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createSafeFetcher, type SafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import type { ExtractionResult, InventorySource } from '../src/cloud/inventory/model.js';
import { vinCheckDigit } from '../src/cloud/inventory/normalize/index.js';
import {
  createInventoryScheduler,
  inventorySyncFor,
  isSourceStale,
  jitterFor,
  recoverStaleRuns,
  runInventorySync,
  setSourceSyncRules,
  startInventorySync,
  SYNC_RULE_DEFAULTS,
  type SyncOptions,
  type SyncResult,
} from '../src/cloud/inventory/sync/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createInventorySource, getInventorySource, pauseInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { createVehicle, updateVehicle } from '../src/cloud/services/vehicles.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * The inventory sync engine against the synthetic ridgeline-motors fixture site (original content, served on
 * 127.0.0.1 port 0 and reached as www.ridgeline-motors.test through the stub resolver and the real safe fetcher).
 * Every run uses an injectable fake clock, so "24 hours later" is a number, not a wait. Testmarket only: nothing here
 * talks to Facebook or to any real dealership website.
 */

const FIXTURE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const HOST = 'www.ridgeline-motors.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const START = Date.parse('2026-11-11T09:00:00.000Z');
const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';
const HOUR = 3_600_000;

const V = {
  outback: '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
  tacoma: '/inventory/used-2022-toyota-tacoma-trd-off-road-3TMCZ5AN1NM412345/',
  f150: '/inventory/new-2024-ford-f-150-xlt-1FTFW1E85RFA12345/',
  cx5: '/inventory/used-2021-mazda-cx-5-touring-JM3KFBCM1M0412345/',
  equinox: '/inventory/certified-2020-chevrolet-equinox-lt-2GNAXUEV0L6123456/',
  rogue: '/inventory/used-2018-nissan-rogue-sv-5N1AT2MV7JC812345/',
  wrangler: '/inventory/used-2017-jeep-wrangler-unlimited-sahara-1C4BJWDGXHL612345/',
  escape: '/inventory/used-2014-ford-escape-se-stock-RM1008/',
  crv: '/inventory/used-2020-honda-cr-v-ex-7FARW2H5XLE012345/',
  crvAgain: '/vehicles/2020-honda-cr-v-ex-awd.html',
};
const VIN = {
  outback: '4S4BSANC6K3212345',
  tacoma: '3TMCZ5AN1NM412345',
  f150: '1FTFW1E85RFA12345',
  cx5: 'JM3KFBCM1M0412345',
  equinox: '2GNAXUEV0L6123456',
  wrangler: '1C4BJWDGXHL612345',
  crv: '7FARW2H5XLE012345',
};
/**
 * The five records that are vehicles in the fixture as shipped: four complete ones, and the new F-150, which the site
 * lists without a mileage (a vehicle with mileage NULL since migration 0039).
 */
const IMPORTED = [VIN.outback, VIN.cx5, VIN.equinox, VIN.crv, VIN.f150].sort();

class FakeClock {
  t = START;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

let t: TestCloud;
let adminA: StaffPrincipal;
let operatorA: StaffPrincipal;
let tenantB: string;
let adminB: StaffPrincipal;
let dealerCounter = 0;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
});

beforeAll(async () => {
  t = await openTestCloud();
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'];
  const user = (tenantId: string, email: string, role: 'tenant_admin' | 'operator') =>
    createStaffUser(t.cloud, { tenantId, email, role, password: 'long-password-1' }).then(principalForUser);
  adminA = await user(t.tenantId, 'sync-admin-a@dealer.test', 'tenant_admin');
  operatorA = await user(t.tenantId, 'sync-op-a@dealer.test', 'operator');
  adminB = await user(tenantB, 'sync-admin-b@dealer.test', 'tenant_admin');
});

afterAll(async () => {
  await t.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Fixture helpers

/** The fixture has no media files: every photo is a few bytes of text served as image/jpeg. */
function photoBody(stock: string, n: number): string {
  return `synthetic photo ${stock}/${n}`;
}
function servePhotos(site: DealerSite): void {
  for (let i = 1; i <= 9; i++) {
    for (let n = 1; n <= 9; n++) site.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, photoBody(`RM100${i}`, n), 'image/jpeg');
  }
}
const photoSha = (stock: string, n: number) => sha256Hex(photoBody(stock, n));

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

function validVin(prefix: string): string {
  return prefix.slice(0, 8) + vinCheckDigit(prefix)! + prefix.slice(9);
}

interface Env {
  site: DealerSite;
  clock: FakeClock;
  fetcher: SafeFetcher;
  tenantId: string;
  dealershipId: string;
  sourceId: string;
  sync(options?: Partial<SyncOptions>): Promise<SyncResult>;
}

function newFetcher(clock: FakeClock): SafeFetcher {
  return createSafeFetcher({
    contactUrl: CONTACT,
    resolver: dnsStub({ [HOST]: ['127.0.0.1'] }).resolve,
    clock,
    allowLoopbackForTests: LOOPBACK_FOR_TESTS,
    totalTimeoutMs: 2000,
  });
}

async function setup(options: { tenantId?: string; staff?: StaffPrincipal; cloud?: TestCloud } = {}): Promise<Env> {
  const tc = options.cloud ?? t;
  const tenantId = options.tenantId ?? tc.tenantId;
  const staff = options.staff ?? (options.cloud ? options.cloud.admin : adminA);
  const dealershipId = (await createDealership(tc.cloud, tenantId, `Ridgeline Motors ${++dealerCounter}`))['dealership_id'] as string;
  const site = await serveDealerSite(FIXTURE, { host: HOST });
  cleanups.push(() => site.close());
  servePhotos(site);
  const clock = new FakeClock();
  const fetcher = newFetcher(clock);
  const source = await createInventorySource(
    tc.cloud,
    staff,
    {
      dealershipId,
      kind: 'website_structured',
      name: 'Ridgeline website',
      baseUrl: `${site.origin}/`,
      authorizationNote: NOTE,
      config: { minDelayMs: 250 },
    },
    { allowTestHosts: true },
  );
  const sourceId = source['source_id'] as string;
  return {
    site,
    clock,
    fetcher,
    tenantId,
    dealershipId,
    sourceId,
    sync: (o = {}) => runInventorySync(tc.cloud, sourceId, 'MANUAL', { fetcher, clock, ...o }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Database views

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
async function changeCount(dealershipId: string): Promise<number> {
  return Number((await db().one('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [dealershipId]))!['n']);
}
async function stateOf(vehicleId: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_vehicle_state WHERE vehicle_id = $1', [vehicleId]))!;
}
async function photos(vehicleId: string, current = true): Promise<Row[]> {
  return db().query(
    `SELECT * FROM vehicle_photos WHERE vehicle_id = $1 AND (retired_at IS NULL) = $2 ORDER BY position, created_at`,
    [vehicleId, current],
  );
}
async function candidates(sourceId: string): Promise<Row[]> {
  return db().query('SELECT * FROM inventory_candidates WHERE source_id = $1 ORDER BY source_key', [sourceId]);
}
async function candidate(sourceId: string, key: string): Promise<Row | undefined> {
  return db().one('SELECT * FROM inventory_candidates WHERE source_id = $1 AND source_key = $2', [sourceId, key]);
}
const issueCodes = (row: Row | undefined) => ((row?.['issues'] ?? []) as { code: string }[]).map((i) => i.code).sort();
async function observations(runId: string): Promise<Row[]> {
  return db().query('SELECT * FROM inventory_observations WHERE run_id = $1 ORDER BY source_key', [runId]);
}
async function observation(runId: string, key: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_observations WHERE run_id = $1 AND source_key = $2', [runId, key]))!;
}
async function run(runId: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [runId]))!;
}
async function source(sourceId: string): Promise<Row> {
  return (await db().one('SELECT * FROM inventory_sources WHERE source_id = $1', [sourceId]))!;
}
async function versions(dealershipId: string): Promise<Record<string, number>> {
  return Object.fromEntries((await vehicles(dealershipId)).map((v) => [v['vin'], v['version']]));
}

async function status(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'ok';
  } catch (err) {
    const e = err as { status?: number; code?: string };
    return `${e.status} ${e.code}`;
  }
}

/** A promise the test resolves itself, for holding a run at a chosen point. */
function gate(): { wait: Promise<void>; open(): void; reached: Promise<void>; arrive(): void } {
  let open!: () => void;
  let arrive!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return { wait, open, reached, arrive };
}

// ---------------------------------------------------------------------------------------------------------------

describe('migration 0011_inventory_sync', () => {
  it('adds per-source sync rules, observation outcomes and the system actor for vehicle changes', async () => {
    const env = await setup();
    expect((await source(env.sourceId))['sync_rules']).toEqual({});
    const result = await env.sync();
    const obs = await observations(result.runId);
    expect(obs.length).toBeGreaterThan(0);
    for (const o of obs) {
      expect(o['reconciled_at']).not.toBeNull();
      expect(o['outcome']).not.toBeNull();
      expect(Array.isArray(o['issues'])).toBe(true);
    }
    // An outcome without reconciled_at (or the reverse) is refused, and so is an unknown outcome.
    const id = obs[0]!['observation_id'];
    await expect(db().query('UPDATE inventory_observations SET reconciled_at = NULL WHERE observation_id = $1', [id])).rejects.toThrow();
    await expect(db().query(`UPDATE inventory_observations SET outcome = 'MAYBE' WHERE observation_id = $1`, [id])).rejects.toThrow();
    await expect(db().query(`UPDATE inventory_sources SET sync_rules = '[]'::jsonb WHERE source_id = $1`, [env.sourceId])).rejects.toThrow();
    const v = await vehicleByVin(env.dealershipId, VIN.outback);
    const insert = (actor: string) =>
      db().query(
        `INSERT INTO vehicle_changes (change_id, tenant_id, dealership_id, vehicle_id, from_version, to_version, kind, actor_type, actor_id)
         VALUES ($1, $2, $3, $4, 1, 1, 'UPDATED', $5, 'x')`,
        [`chg_${actor}_${Date.now()}`, v['tenant_id'], v['dealership_id'], v['vehicle_id'], actor],
      );
    await insert('staff');
    await insert('system');
    await expect(insert('robot')).rejects.toThrow();
  });
});

describe('inventory sync: import and repeat import', () => {
  it('imports complete records as vehicles and everything else as candidates, with evidence and change rows', async () => {
    const env = await setup();
    const result = await env.sync();
    expect(result.state).toBe('SUCCEEDED');
    expect(result.complete).toBe(true);
    expect(result.errorCode).toBeNull();
    expect(result.counts).toMatchObject({ created: 5, unchanged: 0, markedMissing: 0, markedGone: 0, soldNotImported: 1 });

    const rows = await vehicles(env.dealershipId);
    expect(rows.map((v) => v['vin'])).toEqual(IMPORTED);
    for (const v of rows) {
      expect(v['version']).toBe(1);
      expect(v['status']).toBe('IN_STOCK');
      expect(v['tenant_id']).toBe(env.tenantId);
    }
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({
      stock_number: 'RM1001',
      year: 2019,
      make: 'Subaru',
      model: 'Outback',
      trim: '2.5i Premium',
      mileage: 41250,
      price_cents: 2_499_500,
    });
    const current = await photos(outback['vehicle_id']);
    expect(current.map((p) => [p['position'], p['sha256'], p['source_url'], p['content_type']])).toEqual([
      [0, photoSha('RM1001', 1), `${env.site.origin}/media/inventory/RM1001/1.jpg`, 'image/jpeg'],
      [1, photoSha('RM1001', 2), `${env.site.origin}/media/inventory/RM1001/2.jpg`, 'image/jpeg'],
      [2, photoSha('RM1001', 3), `${env.site.origin}/media/inventory/RM1001/3.jpg`, 'image/jpeg'],
    ]);

    const created = await changes(outback['vehicle_id']);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ kind: 'CREATED', from_version: null, to_version: 1, actor_type: 'system', actor_id: 'inventory-sync', run_id: result.runId, source_id: env.sourceId });
    expect(created[0]!['changes']['price_cents']).toEqual([null, 2_499_500]);
    expect(created[0]!['reason']).toMatch(/first seen/i);
    expect(await changeCount(env.dealershipId)).toBe(5);

    const state = await stateOf(outback['vehicle_id']);
    expect(state).toMatchObject({ source_key: VIN.outback, state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null, last_seen_run_id: result.runId });

    // Incomplete records are candidates with issue codes; the duplicate CR-V page is a candidate issue too.
    const open = await candidates(env.sourceId);
    expect(Object.fromEntries(open.map((c) => [c['source_key'], c['state']]))).toEqual({
      [VIN.tacoma]: 'OPEN',
      [VIN.crv]: 'OPEN',
      'stock:RM1006': 'OPEN',
      'stock:RM1008': 'OPEN',
    });
    expect(issueCodes(await candidate(env.sourceId, VIN.tacoma))).toEqual(['MISSING_PRICE']);
    expect(issueCodes(await candidate(env.sourceId, 'stock:RM1006'))).toEqual(['INVALID_VIN']);
    expect(issueCodes(await candidate(env.sourceId, 'stock:RM1008'))).toContain('MISSING_VIN');
    expect(issueCodes(await candidate(env.sourceId, VIN.crv))).toEqual(['DUPLICATE_IN_SOURCE']);

    // Every observation was stored and reconciled exactly once; the sold Wrangler is recorded, not imported.
    const obs = await observations(result.runId);
    expect(obs).toHaveLength(9);
    expect(obs.every((o) => o['reconciled_at'] !== null)).toBe(true);
    expect((await observation(result.runId, VIN.wrangler))['outcome']).toBe('SOLD_NOT_IMPORTED');
    expect((await observation(result.runId, VIN.outback))['outcome']).toBe('CREATED');
    expect((await observation(result.runId, VIN.tacoma))['outcome']).toBe('CANDIDATE');
    expect(await db().one('SELECT 1 FROM vehicles WHERE dealership_id = $1 AND vin = $2', [env.dealershipId, VIN.wrangler])).toBeUndefined();

    const r = await run(result.runId);
    expect(r).toMatchObject({ state: 'SUCCEEDED', complete: true, trigger: 'MANUAL', error_code: null });
    expect(r['finished_at']).not.toBeNull();
    const s = await source(env.sourceId);
    expect(s['last_success_at']).not.toBeNull();
    expect(s['last_error_code']).toBeNull();
    expect(isSourceStale(s, env.clock.now())).toBe(false);
    const audits = await db().query(`SELECT * FROM audit_events WHERE target = $1 ORDER BY at`, [result.runId]);
    expect(audits.map((a) => a['action'])).toEqual(expect.arrayContaining(['INVENTORY_SYNC_STARTED', 'INVENTORY_SYNC_FINISHED']));
    expect(audits.every((a) => a['actor_type'] === 'system' && a['actor_id'] === 'inventory-sync')).toBe(true);
  });

  it('a repeat import of the same site is a no-op: same versions, no change rows, no duplicates, no photo refetch', async () => {
    const env = await setup();
    await env.sync();
    const before = await versions(env.dealershipId);
    const changesBefore = await changeCount(env.dealershipId);
    const photoHits = env.site.hits('/media/inventory/RM1001/1.jpg');
    const candidatesBefore = (await candidates(env.sourceId)).map((c) => [c['candidate_id'], c['state']]);

    env.clock.t += 6 * HOUR;
    const again = await env.sync();
    expect(again.state).toBe('SUCCEEDED');
    expect(again.counts).toMatchObject({ created: 0, updated: 0, unchanged: 5 });
    expect(await versions(env.dealershipId)).toEqual(before);
    expect(await changeCount(env.dealershipId)).toBe(changesBefore);
    expect((await vehicles(env.dealershipId)).map((v) => v['vin'])).toEqual(IMPORTED);
    expect(env.site.hits('/media/inventory/RM1001/1.jpg')).toBe(photoHits);
    expect((await candidates(env.sourceId)).map((c) => [c['candidate_id'], c['state']])).toEqual(candidatesBefore);
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(await photos(outback['vehicle_id'])).toHaveLength(3);
    expect(await photos(outback['vehicle_id'], false)).toHaveLength(0);
    expect((await stateOf(outback['vehicle_id']))['last_seen_run_id']).toBe(again.runId);
    expect((await observation(again.runId, VIN.outback))['outcome']).toBe('UNCHANGED');
  });
});

describe('inventory sync: field changes', () => {
  it('a price change bumps the version exactly once and records old and new values', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, swap('"price": "24995"', '"price": "23995"'));
    env.clock.t += HOUR;
    const second = await env.sync();
    expect(second.counts).toMatchObject({ updated: 1, unchanged: 4 });
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback['version']).toBe(2);
    expect(outback['price_cents']).toBe(2_399_500);
    const rows = await changes(outback['vehicle_id']);
    expect(rows.map((c) => c['kind'])).toEqual(['CREATED', 'UPDATED']);
    expect(rows[1]).toMatchObject({ from_version: 1, to_version: 2, actor_type: 'system', run_id: second.runId, changes: { price_cents: [2_499_500, 2_399_500] } });
    expect(rows[1]!['reason']).toMatch(/price_cents/);

    // The same page again: nothing changes, nothing is bumped.
    env.clock.t += HOUR;
    await env.sync();
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(2);
    expect(await changes(outback['vehicle_id'])).toHaveLength(2);
  });

  it('a mileage change (with a price change in the same run) is one change set and one bump', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, (html) => swap('"value": "41,250"', '"value": "42,010"')(swap('"price": "24995"', '"price": "24500"')(html)));
    env.clock.t += HOUR;
    await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({ version: 2, mileage: 42_010, price_cents: 2_450_000 });
    const rows = await changes(outback['vehicle_id']);
    expect(rows).toHaveLength(2);
    expect(rows[1]!['changes']).toEqual({ mileage: [41_250, 42_010], price_cents: [2_499_500, 2_450_000] });
  });

  it('a value missing from the source never overwrites the stored one (FIELD_MISSING_IN_SOURCE)', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, swap('"price": "24995"', '"price": "Call for price"'));
    env.clock.t += HOUR;
    const second = await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({ version: 1, price_cents: 2_499_500 });
    expect(await changes(outback['vehicle_id'])).toHaveLength(1);
    const obs = await observation(second.runId, VIN.outback);
    expect(obs['outcome']).toBe('UNCHANGED');
    expect(obs['issues']).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'FIELD_MISSING_IN_SOURCE', field: 'price_cents' })]));
    expect((await stateOf(outback['vehicle_id']))['state']).toBe('PRESENT');
    expect(await candidate(env.sourceId, VIN.outback)).toBeUndefined();
  });

  it('identity fields that differ are an IDENTITY_CONFLICT candidate, with no change to the vehicle', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, (html) => swap('"sku": "RM1001"', '"sku": "RM1101"')(swap('"price": "24995"', '"price": "19995"')(html)));
    env.clock.t += HOUR;
    const second = await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({ version: 1, stock_number: 'RM1001', price_cents: 2_499_500 });
    expect(await changes(outback['vehicle_id'])).toHaveLength(1);
    expect((await observation(second.runId, VIN.outback))['outcome']).toBe('CONFLICT');
    const conflict = await candidate(env.sourceId, VIN.outback);
    expect(conflict).toMatchObject({ state: 'OPEN', vehicle_id: outback['vehicle_id'] });
    expect(issueCodes(conflict)).toEqual(['IDENTITY_CONFLICT']);
    expect(JSON.stringify(conflict!['issues'])).toContain('stock_number');
    // Still seen: a conflict is not a disappearance.
    expect((await stateOf(outback['vehicle_id']))).toMatchObject({ state: 'PRESENT', last_seen_run_id: second.runId });

    // The site is fixed: the conflict resolves and the vehicle is untouched.
    env.site.restore(V.outback);
    env.clock.t += HOUR;
    await env.sync();
    expect((await candidate(env.sourceId, VIN.outback))!['state']).toBe('RESOLVED');
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(1);
  });
});

describe('inventory sync: a new vehicle the website lists without a mileage', () => {
  const ODOMETER = '"mileageFromOdometer": { "@type": "QuantitativeValue", "value": "12", "unitCode": "SMI" }, ';
  const withOdometer = swap('"itemCondition": "https://schema.org/NewCondition", ', `"itemCondition": "https://schema.org/NewCondition", ${ODOMETER}`);

  it('is a vehicle with no mileage (NULL, never 0) and condition NEW; a repeat run changes nothing', async () => {
    const env = await setup();
    const result = await env.sync();
    const f150 = await vehicleByVin(env.dealershipId, VIN.f150);
    expect(f150).toMatchObject({ stock_number: 'RM1003', year: 2024, make: 'Ford', model: 'F-150', mileage: null, condition: 'NEW', price_cents: 4_187_000, version: 1, status: 'IN_STOCK' });
    expect(await candidate(env.sourceId, VIN.f150)).toBeUndefined();
    expect((await observation(result.runId, VIN.f150))['outcome']).toBe('CREATED');
    const created = await changes(f150['vehicle_id']);
    expect(created).toHaveLength(1);
    expect(created[0]!['changes']).toMatchObject({ mileage: [null, null], condition: [null, 'NEW'], price_cents: [null, 4_187_000] });
    // The condition is stored for every vehicle whose page states it.
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ condition: 'USED', mileage: 41250 });
    expect(await vehicleByVin(env.dealershipId, VIN.equinox)).toMatchObject({ condition: 'CERTIFIED' });

    env.clock.t += HOUR;
    const again = await env.sync();
    const obs = await observation(again.runId, VIN.f150);
    expect(obs['outcome']).toBe('UNCHANGED');
    expect(obs['issues'] ?? []).toEqual([]); // nothing stored, so nothing "missing in the source"
    expect(await vehicleByVin(env.dealershipId, VIN.f150)).toMatchObject({ mileage: null, version: 1 });
    expect(await changes(f150['vehicle_id'])).toHaveLength(1);
  });

  it('gets its mileage from a later run that shows one, and a run without one afterwards keeps it', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.f150, withOdometer);
    env.clock.t += HOUR;
    await env.sync();
    const f150 = await vehicleByVin(env.dealershipId, VIN.f150);
    expect(f150).toMatchObject({ mileage: 12, version: 2, condition: 'NEW' });
    const rows = await changes(f150['vehicle_id']);
    expect(rows[1]).toMatchObject({ kind: 'UPDATED', from_version: 1, to_version: 2, changes: { mileage: [null, 12] } });

    env.site.replacePage(V.f150, fixtureFile(V.f150));
    env.clock.t += HOUR;
    const third = await env.sync();
    expect(await vehicleByVin(env.dealershipId, VIN.f150)).toMatchObject({ mileage: 12, version: 2 });
    expect((await observation(third.runId, VIN.f150))['issues']).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'FIELD_MISSING_IN_SOURCE', field: 'mileage' })]),
    );
  });

  it('a used, certified or unstated-condition record without a mileage is still a MISSING_MILEAGE candidate', async () => {
    const env = await setup();
    const noOdometer = (html: string) => html.replace(/"mileageFromOdometer": \{[^}]*\}, /, '');
    editPage(env.site, V.outback, noOdometer); // used
    editPage(env.site, V.equinox, noOdometer); // certified
    editPage(env.site, V.f150, swap('"itemCondition": "https://schema.org/NewCondition", ', '')); // condition not stated
    const result = await env.sync();
    for (const vin of [VIN.outback, VIN.equinox, VIN.f150]) {
      expect(await db().one('SELECT 1 FROM vehicles WHERE dealership_id = $1 AND vin = $2', [env.dealershipId, vin])).toBeUndefined();
      expect(issueCodes(await candidate(env.sourceId, vin))).toEqual(['MISSING_MILEAGE']);
      expect((await observation(result.runId, vin))['outcome']).toBe('CANDIDATE');
    }
  });

  it('a vehicle stored before the condition column gets its condition on the next run, without a new version', async () => {
    const env = await setup();
    await env.sync();
    await db().query('UPDATE vehicles SET condition = NULL WHERE dealership_id = $1', [env.dealershipId]);
    const before = await changeCount(env.dealershipId);
    env.clock.t += HOUR;
    await env.sync();
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ condition: 'USED', version: 1 });
    expect(await changeCount(env.dealershipId)).toBe(before);
  });
});

describe('inventory sync: photos', () => {
  it('a changed photo list inserts new photo rows, retires the old ones and bumps once', async () => {
    const env = await setup();
    await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    const old = await photos(outback['vehicle_id']);
    editPage(
      env.site,
      V.outback,
      swap(
        '"image": [ "{{origin}}/media/inventory/RM1001/1.jpg", "{{origin}}/media/inventory/RM1001/2.jpg", "{{origin}}/media/inventory/RM1001/3.jpg" ]',
        '"image": [ "{{origin}}/media/inventory/RM1001/3.jpg", "{{origin}}/media/inventory/RM1001/1.jpg" ]',
      ),
    );
    env.clock.t += HOUR;
    await env.sync();
    const after = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(after['version']).toBe(2);
    const current = await photos(outback['vehicle_id']);
    expect(current.map((p) => [p['position'], p['sha256']])).toEqual([
      [0, photoSha('RM1001', 3)],
      [1, photoSha('RM1001', 1)],
    ]);
    const retired = await photos(outback['vehicle_id'], false);
    expect(retired.map((p) => p['photo_id']).sort()).toEqual(old.map((p) => p['photo_id']).sort());
    const rows = await changes(outback['vehicle_id']);
    expect(rows).toHaveLength(2);
    expect(rows[1]!['changes']['photos']).toEqual([
      [photoSha('RM1001', 1), photoSha('RM1001', 2), photoSha('RM1001', 3)],
      [photoSha('RM1001', 3), photoSha('RM1001', 1)],
    ]);

    // New addresses for the same pictures: fetched and compared by sha256, so nothing changes and nothing bumps.
    env.site.replacePage('/media/cdn/a.jpg', photoBody('RM1001', 3), 'image/jpeg');
    env.site.replacePage('/media/cdn/b.jpg', photoBody('RM1001', 1), 'image/jpeg');
    editPage(
      env.site,
      V.outback,
      swap(
        '"image": [ "{{origin}}/media/inventory/RM1001/1.jpg", "{{origin}}/media/inventory/RM1001/2.jpg", "{{origin}}/media/inventory/RM1001/3.jpg" ]',
        '"image": [ "{{origin}}/media/cdn/a.jpg", "{{origin}}/media/cdn/b.jpg" ]',
      ),
    );
    env.clock.t += HOUR;
    await env.sync();
    expect(env.site.hits('/media/cdn/a.jpg')).toBe(1);
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(2);
    expect(await changes(outback['vehicle_id'])).toHaveLength(2);
    expect(await photos(outback['vehicle_id'])).toHaveLength(2);
    // ...and the next run does not fetch them again.
    env.clock.t += HOUR;
    await env.sync();
    expect(env.site.hits('/media/cdn/a.jpg')).toBe(1);
  });

  it('a photo that cannot be fetched keeps the stored photos and says so (PHOTOS_UNAVAILABLE)', async () => {
    const env = await setup();
    await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    editPage(env.site, V.outback, swap('/media/inventory/RM1001/3.jpg', '/media/inventory/RM1001/4.jpg'));
    env.site.fail('/media/inventory/RM1001/4.jpg', 404);
    env.clock.t += HOUR;
    const second = await env.sync();
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(1);
    expect(await photos(outback['vehicle_id'])).toHaveLength(3);
    expect((await observation(second.runId, VIN.outback))['issues']).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'PHOTOS_UNAVAILABLE' })]),
    );
    // Once the photo can be fetched, the next run applies the new list.
    env.site.replacePage('/media/inventory/RM1001/4.jpg', photoBody('RM1001', 4), 'image/jpeg');
    env.clock.t += HOUR;
    await env.sync();
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(2);
    expect((await photos(outback['vehicle_id'])).map((p) => p['sha256'])).toEqual([photoSha('RM1001', 1), photoSha('RM1001', 2), photoSha('RM1001', 4)]);
  });
});

describe('inventory sync: availability', () => {
  it('a vehicle missing from complete runs is MISSING first and GONE (SOLD) only after N runs and H hours; seen again it is RESTORED', async () => {
    const env = await setup();
    await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    setListed(env.site, [V.outback], false);

    env.clock.t += HOUR;
    const first = await env.sync();
    expect(first.state).toBe('SUCCEEDED');
    expect(first.counts).toMatchObject({ markedMissing: 1, markedGone: 0 });
    let state = await stateOf(outback['vehicle_id']);
    expect(state).toMatchObject({ state: 'MISSING', consecutive_missing_runs: 1 });
    expect(new Date(state['missing_since']).getTime()).toBeGreaterThanOrEqual(START + HOUR);
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'IN_STOCK', version: 1 });
    const missingSince = state['missing_since'];

    // Second complete miss one hour later: two runs, but not yet 24 hours.
    env.clock.t += HOUR;
    await env.sync();
    state = await stateOf(outback['vehicle_id']);
    expect(state).toMatchObject({ state: 'MISSING', consecutive_missing_runs: 2 });
    expect(state['missing_since']).toEqual(missingSince);
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'IN_STOCK', version: 1 });

    // A day later: both thresholds are met.
    env.clock.t += 24 * HOUR;
    const gone = await env.sync();
    expect(gone.counts).toMatchObject({ markedGone: 1 });
    state = await stateOf(outback['vehicle_id']);
    expect(state).toMatchObject({ state: 'GONE', consecutive_missing_runs: 3 });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'SOLD', version: 2 });
    let rows = await changes(outback['vehicle_id']);
    expect(rows.map((c) => c['kind'])).toEqual(['CREATED', 'MARKED_MISSING', 'MARKED_GONE']);
    expect(rows[1]).toMatchObject({ from_version: 1, to_version: 1 });
    expect(rows[2]).toMatchObject({ from_version: 1, to_version: 2, changes: { status: ['IN_STOCK', 'SOLD'] } });
    expect(rows[2]!['reason']).toContain('missingRunsForGone=2');
    expect(rows[2]!['reason']).toContain('missingHoursForGone=24');

    // Back on the site: RESTORED, in stock again. Never deleted at any point.
    setListed(env.site, [V.outback], true);
    env.clock.t += HOUR;
    const back = await env.sync();
    expect(back.counts).toMatchObject({ restored: 1 });
    expect(await stateOf(outback['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null });
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'IN_STOCK', version: 3 });
    rows = await changes(outback['vehicle_id']);
    expect(rows.at(-1)).toMatchObject({ kind: 'RESTORED', from_version: 2, to_version: 3, changes: { status: ['SOLD', 'IN_STOCK'] } });
    expect((await vehicles(env.dealershipId)).map((v) => v['vin'])).toEqual(IMPORTED);
  });

  it('a detail page that explicitly shows SoldOut makes the vehicle GONE at once, with the reason', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.outback, swap('"availability": "https://schema.org/InStock"', '"availability": "https://schema.org/SoldOut"'));
    env.clock.t += HOUR;
    await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback).toMatchObject({ status: 'SOLD', version: 2 });
    expect((await stateOf(outback['vehicle_id']))['state']).toBe('GONE');
    const rows = await changes(outback['vehicle_id']);
    expect(rows.at(-1)).toMatchObject({ kind: 'MARKED_GONE', changes: { status: ['IN_STOCK', 'SOLD'] } });
    expect(rows.at(-1)!['reason']).toMatch(/shows it SOLD.*goneOnExplicitSold=true/);

    env.site.restore(V.outback);
    env.clock.t += HOUR;
    await env.sync();
    expect(await vehicleByVin(env.dealershipId, VIN.outback)).toMatchObject({ status: 'IN_STOCK', version: 3 });
    expect((await stateOf(outback['vehicle_id']))['state']).toBe('PRESENT');
  });

  it('the thresholds are per-source rules', async () => {
    const env = await setup();
    expect(await status(() => setSourceSyncRules(t.cloud, adminA, env.sourceId, { missingRunsForGone: 0 }))).toBe('400 INVALID_INPUT');
    expect(await status(() => setSourceSyncRules(t.cloud, adminA, env.sourceId, { somethingElse: 1 }))).toBe('400 INVALID_INPUT');
    expect(await status(() => setSourceSyncRules(t.cloud, operatorA, env.sourceId, { missingRunsForGone: 1 }))).toBe('403 ADMIN_ONLY');
    const saved = await setSourceSyncRules(t.cloud, adminA, env.sourceId, { missingRunsForGone: 1, missingHoursForGone: 0, goneOnExplicitSold: false });
    expect(saved['sync_rules']).toEqual({ ...SYNC_RULE_DEFAULTS, missingRunsForGone: 1, missingHoursForGone: 0, goneOnExplicitSold: false });

    await env.sync();
    setListed(env.site, [V.outback], false);
    editPage(env.site, V.cx5, swap('"availability": "https://schema.org/InStock"', '"availability": "https://schema.org/SoldOut"'));
    env.clock.t += HOUR;
    const second = await env.sync();
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback['status']).toBe('SOLD');
    expect((await changes(outback['vehicle_id'])).at(-1)!['reason']).toContain('missingRunsForGone=1');
    // goneOnExplicitSold=false: the SoldOut page is noted, not acted on.
    const cx5 = await vehicleByVin(env.dealershipId, VIN.cx5);
    expect(cx5).toMatchObject({ status: 'IN_STOCK', version: 1 });
    expect((await observation(second.runId, VIN.cx5))['issues']).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'SOLD_ON_SOURCE' })]));
  });
});

describe('inventory sync: failed and suspect runs mark nothing', () => {
  it('a detail page answering 500 makes the run PARTIAL: no missing marks, the error is recorded', async () => {
    const env = await setup();
    await env.sync();
    env.site.fail(V.equinox, 500);
    editPage(env.site, V.outback, swap('"price": "24995"', '"price": "23995"'));
    env.clock.t += HOUR;
    const partial = await env.sync();
    expect(partial.state).toBe('PARTIAL');
    expect(partial.complete).toBe(false);
    expect(partial.errorCode).toBe('FETCH_FAILED');
    const equinox = await vehicleByVin(env.dealershipId, VIN.equinox);
    expect(await stateOf(equinox['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0, missing_since: null });
    expect(await changes(equinox['vehicle_id'])).toHaveLength(1);
    // What was seen is still applied: a price shown on a page is evidence, a page that failed is not absence.
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['price_cents']).toBe(2_399_500);
    const s = await source(env.sourceId);
    expect(s['last_error_code']).toBe('FETCH_FAILED');
    expect(isSourceStale(s, env.clock.now())).toBe(true);
    expect((await run(partial.runId))['error_detail']).toContain(V.equinox);
  });

  it('a site that is down makes the run FAILED: nothing marked, the source is stale', async () => {
    const env = await setup();
    const first = await env.sync();
    const lastSuccess = (await source(env.sourceId))['last_success_at'];
    await env.site.close();
    env.clock.t += HOUR;
    const failed = await env.sync();
    expect(failed.state).toBe('FAILED');
    expect(failed.errorCode).toBe('FETCH_FAILED');
    expect(failed.counts).toMatchObject({ markedMissing: 0, markedGone: 0 });
    for (const v of await vehicles(env.dealershipId)) {
      expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0, last_seen_run_id: first.runId });
      expect(v['version']).toBe(1);
    }
    const s = await source(env.sourceId);
    expect(s['last_error_code']).toBe('FETCH_FAILED');
    expect(s['last_success_at']).toEqual(lastSuccess);
    expect(isSourceStale(s, env.clock.now())).toBe(true);
    expect(await observations(failed.runId)).toHaveLength(0);
  });

  it('a site blocking the crawler or disallowing it in robots.txt marks nothing and says why', async () => {
    const env = await setup();
    await env.sync();
    env.site.challenge('/sitemaps/inventory.xml');
    env.clock.t += HOUR;
    const blocked = await env.sync();
    expect(blocked.state).not.toBe('SUCCEEDED');
    expect(blocked.errorCode).toBe('BLOCKED_BY_SITE');
    env.site.restore('/sitemaps/inventory.xml');

    // robots.txt is cached for a day; past that the new policy applies.
    env.site.setRobots('User-agent: *\nDisallow: /\n');
    env.clock.t += 25 * HOUR;
    const disallowed = await env.sync();
    expect(disallowed.state).toBe('FAILED');
    expect(disallowed.errorCode).toBe('ROBOTS_DISALLOWED');
    for (const v of await vehicles(env.dealershipId)) expect((await stateOf(v['vehicle_id']))['state']).toBe('PRESENT');
    expect((await source(env.sourceId))['last_error_code']).toBe('ROBOTS_DISALLOWED');
  });

  it('a complete run that sees under half of the vehicles is held (MASS_DISAPPEARANCE_HOLD), and so is a run that sees none', async () => {
    const env = await setup();
    await env.sync();
    setListed(env.site, [V.cx5, V.equinox, V.crv, V.crvAgain], false);
    env.clock.t += HOUR;
    const held = await env.sync();
    expect(held.state).toBe('PARTIAL');
    expect(held.complete).toBe(true);
    expect(held.errorCode).toBe('MASS_DISAPPEARANCE_HOLD');
    expect(held.counts).toMatchObject({ markedMissing: 0, previous: 5, seen: 2 });
    for (const v of await vehicles(env.dealershipId)) expect(await stateOf(v['vehicle_id'])).toMatchObject({ state: 'PRESENT', consecutive_missing_runs: 0 });
    const s = await source(env.sourceId);
    expect(s['last_error_code']).toBe('MASS_DISAPPEARANCE_HOLD');
    expect(isSourceStale(s, env.clock.now())).toBe(true);
    expect((await run(held.runId))['error_detail']).toMatch(/2 of 5/);

    // An adapter that reports a complete crawl with no records at all.
    const empty: InventorySource = {
      kind: 'website_structured',
      validateConfig: (raw) => ({ ok: true, config: raw }),
      run: async (): Promise<ExtractionResult> => ({ vehicles: [], errors: [], pagesFetched: 1, complete: true }),
    };
    env.clock.t += HOUR;
    const none = await env.sync({ adapters: { website_structured: empty } });
    expect(none).toMatchObject({ state: 'PARTIAL', errorCode: 'MASS_DISAPPEARANCE_HOLD' });
    for (const v of await vehicles(env.dealershipId)) expect((await stateOf(v['vehicle_id']))['state']).toBe('PRESENT');

    // The site is whole again: an ordinary run, and the source is fresh.
    setListed(env.site, [V.cx5, V.equinox, V.crv, V.crvAgain], true);
    env.clock.t += HOUR;
    const ok = await env.sync();
    expect(ok.state).toBe('SUCCEEDED');
    expect(isSourceStale(await source(env.sourceId), env.clock.now())).toBe(false);
  });

  it('a source kind without an adapter fails with UNSUPPORTED_SOURCE and marks nothing', async () => {
    const env = await setup();
    await env.sync();
    await db().query(`UPDATE inventory_sources SET kind = 'feed_csv' WHERE source_id = $1`, [env.sourceId]);
    env.clock.t += HOUR;
    const result = await env.sync();
    expect(result).toMatchObject({ state: 'FAILED', errorCode: 'UNSUPPORTED_SOURCE' });
    for (const v of await vehicles(env.dealershipId)) expect((await stateOf(v['vehicle_id']))['state']).toBe('PRESENT');
  });
});

describe('inventory sync: identity', () => {
  it('the same VIN twice in one run is one vehicle plus a DUPLICATE_IN_SOURCE candidate', async () => {
    const env = await setup();
    const result = await env.sync();
    const crv = await vehicleByVin(env.dealershipId, VIN.crv);
    expect(crv['description']).not.toBe('');
    const obs = await observation(result.runId, VIN.crv);
    expect(obs['raw_evidence']['duplicates']).toEqual([`${env.site.origin}${V.crvAgain}`]);
    expect(obs['issues']).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_IN_SOURCE' })]));
    const dup = await candidate(env.sourceId, VIN.crv);
    expect(dup).toMatchObject({ state: 'OPEN', vehicle_id: crv['vehicle_id'] });

    // The duplicate page goes away: the candidate resolves, the vehicle is unchanged.
    setListed(env.site, [V.crvAgain], false);
    env.clock.t += HOUR;
    await env.sync();
    expect((await candidate(env.sourceId, VIN.crv))!['state']).toBe('RESOLVED');
    expect((await vehicleByVin(env.dealershipId, VIN.crv))['version']).toBe(1);
  });

  it('a candidate becomes a vehicle once the source completes it', async () => {
    const env = await setup();
    await env.sync();
    editPage(env.site, V.tacoma, swap('"price": "Call for price"', '"price": "31500"'));
    const rogueVin = validVin('5N1AT2MV7JC812345');
    editPage(env.site, V.rogue, swap('"vehicleIdentificationNumber": "5N1AT2MV7JC812345"', `"vehicleIdentificationNumber": "${rogueVin}"`));
    env.clock.t += HOUR;
    const second = await env.sync();
    expect(second.counts).toMatchObject({ created: 2 });
    const tacoma = await vehicleByVin(env.dealershipId, VIN.tacoma);
    expect(tacoma).toMatchObject({ version: 1, price_cents: 3_150_000, stock_number: 'RM1002' });
    expect(await candidate(env.sourceId, VIN.tacoma)).toMatchObject({ state: 'RESOLVED', vehicle_id: tacoma['vehicle_id'] });
    // The Nissan was a candidate under its stock number; with a valid VIN it is a vehicle and that candidate resolves.
    const rogue = await vehicleByVin(env.dealershipId, rogueVin);
    expect(await candidate(env.sourceId, 'stock:RM1006')).toMatchObject({ state: 'RESOLVED', vehicle_id: rogue['vehicle_id'] });
    expect((await changes(tacoma['vehicle_id'])).map((c) => c['kind'])).toEqual(['CREATED']);
  });

  it('a matching manual vehicle (same dealership, VIN and stock) is linked, not duplicated', async () => {
    const env = await setup();
    const manual = await createVehicle(t.cloud, adminA, {
      dealershipId: env.dealershipId,
      vin: VIN.outback,
      stockNumber: 'RM1001',
      year: 2019,
      make: 'Subaru',
      model: 'Outback',
      trim: '2.5i Premium',
      mileage: 41_000,
      priceCents: 2_599_500,
      description: 'Entered by staff',
      photos: [],
    });
    // Same VIN as the CX-5 but another stock number: not the same car as far as the sync can tell.
    const other = await createVehicle(t.cloud, adminA, {
      dealershipId: env.dealershipId,
      vin: VIN.cx5,
      stockNumber: 'X999',
      year: 2021,
      make: 'Mazda',
      model: 'CX-5',
      mileage: 36_000,
      priceCents: 2_700_000,
      photos: [],
    });
    const result = await env.sync();
    expect(result.counts).toMatchObject({ linked: 1, created: 3, conflicts: 1 });
    const outback = await vehicleByVin(env.dealershipId, VIN.outback);
    expect(outback['vehicle_id']).toBe(manual['vehicle_id']);
    expect(outback).toMatchObject({ version: 2, mileage: 41_250, price_cents: 2_499_500 });
    const rows = await changes(outback['vehicle_id']);
    expect(rows.map((c) => [c['kind'], c['from_version'], c['to_version'], c['actor_type']])).toEqual([
      ['LINKED', 1, 1, 'system'],
      ['UPDATED', 1, 2, 'system'],
    ]);
    expect(rows[1]!['changes']).toMatchObject({ mileage: [41_000, 41_250], price_cents: [2_599_500, 2_499_500] });
    expect((await photos(outback['vehicle_id'])).map((p) => p['sha256'])).toEqual([photoSha('RM1001', 1), photoSha('RM1001', 2), photoSha('RM1001', 3)]);
    expect(await stateOf(outback['vehicle_id'])).toMatchObject({ source_key: VIN.outback, state: 'PRESENT' });

    const cx5 = await vehicleByVin(env.dealershipId, VIN.cx5);
    expect(cx5['vehicle_id']).toBe(other['vehicle_id']);
    expect(cx5['version']).toBe(1);
    expect(issueCodes(await candidate(env.sourceId, VIN.cx5))).toEqual(['IDENTITY_CONFLICT']);
    expect((await vehicles(env.dealershipId)).map((v) => v['vin'])).toEqual(IMPORTED);

    // A staff edit still bumps the version on every call, as before.
    await updateVehicle(t.cloud, adminA, outback['vehicle_id'], { description: 'Edited by staff' });
    expect((await vehicleByVin(env.dealershipId, VIN.outback))['version']).toBe(3);
  });
});

describe('inventory sync: crash safety', () => {
  it('a crash inside a reconcile rolls that observation back; the re-run applies everything exactly once', async () => {
    const env = await setup();
    const crashed = await env.sync({
      hooks: {
        insideReconcile: (_obs, index) => {
          if (index === 2) throw new Error('injected crash');
        },
      },
    });
    expect(crashed.state).toBe('FAILED');
    expect(crashed.errorCode).toBe('RECONCILE_FAILED');
    const firstObs = await observations(crashed.runId);
    expect(firstObs).toHaveLength(9);
    expect(firstObs.filter((o) => o['reconciled_at'] !== null)).toHaveLength(2);
    expect(firstObs.filter((o) => o['outcome'] !== null)).toHaveLength(2);
    const createdBefore = await vehicles(env.dealershipId);
    expect(createdBefore.length).toBeLessThanOrEqual(2);
    expect(await changeCount(env.dealershipId)).toBe(createdBefore.length);
    expect((await source(env.sourceId))['last_error_code']).toBe('RECONCILE_FAILED');

    env.clock.t += HOUR;
    const rerun = await env.sync();
    expect(rerun.state).toBe('SUCCEEDED');
    expect((await vehicles(env.dealershipId)).map((v) => v['vin'])).toEqual(IMPORTED);
    expect(Object.values(await versions(env.dealershipId))).toEqual([1, 1, 1, 1, 1]);
    const created = await db().query(`SELECT vehicle_id, count(*) AS n FROM vehicle_changes WHERE dealership_id = $1 AND kind = 'CREATED' GROUP BY vehicle_id`, [env.dealershipId]);
    expect(created).toHaveLength(5);
    expect(created.every((r) => Number(r['n']) === 1)).toBe(true);
    expect(await changeCount(env.dealershipId)).toBe(5);
    expect((await observations(rerun.runId)).every((o) => o['reconciled_at'] !== null)).toBe(true);
    // The crashed run's observations stay as they were: two applied, the rest never applied by anyone.
    expect((await observations(crashed.runId)).filter((o) => o['reconciled_at'] !== null)).toHaveLength(2);
  });

  it('a run that stops heartbeating is ABANDONED by the next run, and if it wakes up it applies nothing', async () => {
    const env = await setup();
    const hold = gate();
    const zombie = await startInventorySync(t.cloud, env.sourceId, 'SCHEDULED', {
      fetcher: env.fetcher,
      clock: env.clock,
      hooks: {
        beforeReconcile: async (_obs, index) => {
          if (index !== 1) return;
          hold.arrive();
          await hold.wait;
        },
      },
    });
    await hold.reached;
    expect((await run(zombie.runId))['state']).toBe('RUNNING');
    // The worker is "dead": no heartbeat for longer than the timeout (10 minutes by default).
    env.clock.t += 11 * 60_000;
    const next = await env.sync();
    expect(next.state).toBe('SUCCEEDED');
    expect(await run(zombie.runId)).toMatchObject({ state: 'ABANDONED', error_code: 'HEARTBEAT_TIMEOUT' });
    const afterNext = await changeCount(env.dealershipId);

    hold.open();
    const late = await zombie.finished;
    expect(late.state).toBe('ABANDONED');
    expect(await changeCount(env.dealershipId)).toBe(afterNext);
    expect((await vehicles(env.dealershipId)).map((v) => v['vin'])).toEqual(IMPORTED);
    expect(Object.values(await versions(env.dealershipId))).toEqual([1, 1, 1, 1, 1]);
    const zombieObs = await observations(zombie.runId);
    expect(zombieObs.filter((o) => o['reconciled_at'] !== null)).toHaveLength(1);
    expect(await run(zombie.runId)).toMatchObject({ state: 'ABANDONED', error_code: 'HEARTBEAT_TIMEOUT' });
    // The abandoned run did not touch the source's freshness after the good run.
    expect((await source(env.sourceId))['last_error_code']).toBeNull();
  });

  it('recoverStaleRuns abandons only runs whose heartbeat is older than the timeout', async () => {
    const env = await setup();
    const hold = gate();
    const started = await startInventorySync(t.cloud, env.sourceId, 'MANUAL', {
      fetcher: env.fetcher,
      clock: env.clock,
      hooks: { beforeReconcile: async () => { hold.arrive(); await hold.wait; } },
    });
    await hold.reached;
    expect(await recoverStaleRuns(t.cloud, { now: env.clock.now(), sourceId: env.sourceId })).toEqual([]);
    expect(await recoverStaleRuns(t.cloud, { now: env.clock.now() + 11 * 60_000, sourceId: env.sourceId })).toEqual([started.runId]);
    expect((await source(env.sourceId))['last_error_code']).toBe('ABANDONED');
    hold.open();
    expect((await started.finished).state).toBe('ABANDONED');
  });
});

describe('inventory sync: isolation and concurrency', () => {
  it('two dealerships in two tenants with the same VINs are fully isolated', async () => {
    const a = await setup();
    const b = await setup({ tenantId: tenantB, staff: adminB });
    await a.sync();
    await b.sync();
    const va = await vehicles(a.dealershipId);
    const vb = await vehicles(b.dealershipId);
    expect(va.map((v) => v['vin'])).toEqual(IMPORTED);
    expect(vb.map((v) => v['vin'])).toEqual(IMPORTED);
    expect(va.every((v) => v['tenant_id'] === t.tenantId)).toBe(true);
    expect(vb.every((v) => v['tenant_id'] === tenantB)).toBe(true);
    const idsA = new Set(va.map((v) => v['vehicle_id']));
    expect(vb.some((v) => idsA.has(v['vehicle_id']))).toBe(false);

    editPage(a.site, V.outback, swap('"price": "24995"', '"price": "23995"'));
    setListed(b.site, [V.outback], false);
    a.clock.t += HOUR;
    b.clock.t += HOUR;
    await a.sync();
    await b.sync();
    const outbackA = await vehicleByVin(a.dealershipId, VIN.outback);
    const outbackB = await vehicleByVin(b.dealershipId, VIN.outback);
    expect(outbackA).toMatchObject({ version: 2, price_cents: 2_399_500 });
    expect(outbackB).toMatchObject({ version: 1, price_cents: 2_499_500 });
    expect((await stateOf(outbackA['vehicle_id']))['state']).toBe('PRESENT');
    expect((await stateOf(outbackB['vehicle_id']))['state']).toBe('MISSING');
    for (const c of await db().query('SELECT * FROM vehicle_changes WHERE dealership_id = $1', [b.dealershipId])) expect(c['tenant_id']).toBe(tenantB);
    for (const c of await candidates(b.sourceId)) expect(c['tenant_id']).toBe(tenantB);

    // Another tenant's staff cannot see or steer a source.
    expect(await status(() => getInventorySource(t.cloud, adminB, a.sourceId))).toBe('404 NOT_FOUND');
    expect(await status(() => setSourceSyncRules(t.cloud, adminB, a.sourceId, { missingRunsForGone: 1 }))).toBe('404 NOT_FOUND');
  });

  it('a second run of the same source while one is running is refused', async () => {
    const env = await setup();
    const hold = gate();
    const first = await startInventorySync(t.cloud, env.sourceId, 'MANUAL', {
      fetcher: env.fetcher,
      clock: env.clock,
      hooks: { beforeReconcile: async (_o, i) => { if (i === 0) { hold.arrive(); await hold.wait; } } },
    });
    await hold.reached;
    expect(await status(() => env.sync())).toBe('409 SYNC_ALREADY_RUNNING');
    expect(Number((await db().one(`SELECT count(*) AS n FROM inventory_sync_runs WHERE source_id = $1`, [env.sourceId]))!['n'])).toBe(1);
    hold.open();
    expect((await first.finished).state).toBe('SUCCEEDED');
    env.clock.t += HOUR;
    expect((await env.sync()).state).toBe('SUCCEEDED');
  });

  it('a paused source is not synced', async () => {
    const env = await setup();
    await pauseInventorySource(t.cloud, adminA, env.sourceId);
    expect(await status(() => env.sync())).toBe('409 SOURCE_NOT_ACTIVE');
  });
});

describe('freshness', () => {
  it('isSourceStale: never synced, older than twice the refresh interval, or the last run failed or was held', () => {
    const now = START;
    const base = { refresh_interval_minutes: 360, sync_rules: {}, last_error_code: null };
    expect(isSourceStale({ ...base, last_success_at: null }, now)).toBe(true);
    expect(isSourceStale({ ...base, last_success_at: new Date(now - 11 * HOUR) }, now)).toBe(false);
    expect(isSourceStale({ ...base, last_success_at: new Date(now - 12 * HOUR - 1) }, now)).toBe(true);
    expect(isSourceStale({ ...base, last_success_at: new Date(now - HOUR).toISOString() }, new Date(now))).toBe(false);
    expect(isSourceStale({ ...base, last_success_at: new Date(now - HOUR), last_error_code: 'FETCH_FAILED' }, now)).toBe(true);
    expect(isSourceStale({ ...base, sync_rules: { staleAfterIntervals: 4 }, last_success_at: new Date(now - 20 * HOUR) }, now)).toBe(false);
  });
});

describe('scheduler', () => {
  let own: TestCloud;
  beforeAll(async () => {
    own = await openTestCloud();
  });
  afterAll(async () => {
    await own.close();
  });

  it('starts due ACTIVE sources with jitter under a global concurrency cap, and refuses run-now when busy', async () => {
    const one = await setup({ cloud: own });
    const two = await setup({ cloud: own });
    const paused = await setup({ cloud: own });
    await pauseInventorySource(own.cloud, own.admin, paused.sourceId);
    // One clock and one fetcher for the scheduler, as in production.
    const clock = one.clock;
    const scheduler = createInventoryScheduler({ cloud: own.cloud, fetcher: one.fetcher, clock, concurrency: 1, jitterMs: 0 });
    cleanups.push(() => scheduler.close());

    expect(await scheduler.tick()).toHaveLength(1);
    await scheduler.idle();
    expect(await scheduler.tick()).toHaveLength(1);
    await scheduler.idle();
    expect(await scheduler.tick()).toEqual([]);
    const runs = await own.cloud.db.query('SELECT * FROM inventory_sync_runs ORDER BY started_at');
    expect(runs.map((r) => r['source_id']).sort()).toEqual([one.sourceId, two.sourceId].sort());
    expect(runs.every((r) => r['trigger'] === 'SCHEDULED' && r['state'] === 'SUCCEEDED')).toBe(true);

    // Due again after the refresh interval (360 minutes by default), one at a time.
    clock.t += 361 * 60_000;
    const hold = gate();
    const held = createInventoryScheduler({
      cloud: own.cloud,
      fetcher: one.fetcher,
      clock,
      concurrency: 1,
      jitterMs: 0,
      hooks: { beforeReconcile: async () => { hold.arrive(); await hold.wait; } },
    });
    cleanups.push(() => held.close());
    expect(await held.tick()).toHaveLength(1);
    await hold.reached;
    expect(await held.tick()).toEqual([]);
    expect(await status(() => held.runNow(own.admin, two.sourceId))).toBe('409 SYNC_BUSY');
    hold.open();
    await held.idle();
    const manual = await held.runNow(own.admin, two.sourceId);
    await held.idle();
    expect(await own.cloud.db.one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [manual.runId])).toMatchObject({
      trigger: 'MANUAL',
      state: 'SUCCEEDED',
      requested_by_user_id: own.admin.userId,
    });
    expect(await own.cloud.db.one(`SELECT 1 FROM inventory_sync_runs WHERE source_id = $1`, [paused.sourceId])).toBeUndefined();
  });

  it('spreads sources with a stable jitter and stops cleanly on close', async () => {
    expect(jitterFor('src_a', 0)).toBe(0);
    const j = jitterFor('src_a', 600_000);
    expect(j).toBe(jitterFor('src_a', 600_000));
    expect(j).toBeGreaterThanOrEqual(0);
    expect(j).toBeLessThan(600_000);

    const env = await setup({ cloud: own });
    const hold = gate();
    const scheduler = createInventoryScheduler({
      cloud: own.cloud,
      fetcher: env.fetcher,
      clock: env.clock,
      concurrency: 1,
      jitterMs: 0,
      hooks: { beforeReconcile: async () => { hold.arrive(); await hold.wait; } },
    });
    scheduler.start(10);
    await hold.reached;
    const runId = (await own.cloud.db.one(`SELECT run_id FROM inventory_sync_runs WHERE source_id = $1 AND state = 'RUNNING'`, [env.sourceId]))!['run_id'];
    const closing = scheduler.close();
    hold.open();
    await closing;
    expect(await own.cloud.db.one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [runId])).toMatchObject({ state: 'ABANDONED', error_code: 'STOPPED' });
    const count = async () => Number((await own.cloud.db.one('SELECT count(*) AS n FROM inventory_sync_runs WHERE source_id = $1', [env.sourceId]))!['n']);
    const before = await count();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await count()).toBe(before);
    // Out of the way of the next test, which shares this database and would otherwise see this source as due.
    await pauseInventorySource(own.cloud, own.admin, env.sourceId);
  });

  it('a source whose last run was abandoned is retried with the RECOVERY trigger', async () => {
    const env = await setup({ cloud: own });
    const hold = gate();
    const stuck = await startInventorySync(own.cloud, env.sourceId, 'SCHEDULED', {
      fetcher: env.fetcher,
      clock: env.clock,
      hooks: { beforeReconcile: async () => { hold.arrive(); await hold.wait; } },
    });
    await hold.reached;
    env.clock.t += 11 * 60_000;
    const scheduler = createInventoryScheduler({ cloud: own.cloud, fetcher: env.fetcher, clock: env.clock, concurrency: 1, jitterMs: 0 });
    cleanups.push(() => scheduler.close());
    const started = await scheduler.tick();
    expect(started).toHaveLength(1);
    await scheduler.idle();
    expect(await own.cloud.db.one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [started[0]])).toMatchObject({ trigger: 'RECOVERY', state: 'SUCCEEDED' });
    hold.open();
    expect((await stuck.finished).state).toBe('ABANDONED');
  });
});

describe('run-now and sync-rules endpoints', () => {
  let own: TestCloud;
  let server: CloudServer;
  let plain: CloudServer;
  let clock: FakeClock;
  beforeAll(async () => {
    own = await openTestCloud();
    clock = new FakeClock();
    server = await startCloudServer({ cloud: own.cloud, reaperIntervalMs: 0, inventorySync: { fetcher: newFetcher(clock), clock, intervalMs: 0, jitterMs: 0 } });
    plain = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  });
  afterAll(async () => {
    await server.close();
    await plain.close();
    await own.close();
  });

  async function call(base: CloudServer, method: string, urlPath: string, token: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers['authorization'] = `Bearer ${token}`;
    const res = await fetch(base.url + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  }
  const login = async (base: CloudServer, email: string, password: string) =>
    (await call(base, 'POST', '/v1/admin/login', null, { email, password })).body.token as string;

  it('POST /sources/:id/run starts a manual run for the tenant\'s own staff only', async () => {
    const env = await setup({ cloud: own });
    const otherTenant = (await createTenant(own.cloud, 'Other tenant'))['tenant_id'];
    await createStaffUser(own.cloud, { tenantId: own.tenantId, email: 'op@a.test', role: 'operator', password: 'long-password-1' });
    await createStaffUser(own.cloud, { tenantId: otherTenant, email: 'admin@other.test', role: 'tenant_admin', password: 'long-password-1' });
    const op = await login(server, 'op@a.test', 'long-password-1');
    const other = await login(server, 'admin@other.test', 'long-password-1');

    expect((await call(server, 'POST', `/v1/admin/inventory/sources/${env.sourceId}/run`, null, {})).status).toBe(401);
    expect((await call(server, 'POST', `/v1/admin/inventory/sources/${env.sourceId}/run`, other, {})).status).toBe(404);
    expect((await call(server, 'POST', `/v1/admin/inventory/sources/${env.sourceId}/run`, op, { extra: 1 })).status).toBe(400);
    const started = await call(server, 'POST', `/v1/admin/inventory/sources/${env.sourceId}/run`, op, {});
    expect(started.status).toBe(202);
    expect(started.body.run_id).toMatch(/^isr_/);
    await inventorySyncFor(own.cloud)!.idle();
    const runView = await call(server, 'GET', `/v1/admin/inventory/runs/${started.body.run_id}`, op);
    expect(runView.status).toBe(200);
    expect(JSON.stringify(runView.body)).toContain('SUCCEEDED');
    expect(Number((await own.cloud.db.one(`SELECT count(*) AS n FROM audit_events WHERE action = 'INVENTORY_SYNC_REQUESTED' AND target = $1`, [env.sourceId]))!['n'])).toBe(1);
  });

  it('PUT /sources/:id/sync-rules stores checked rules (admins only)', async () => {
    const env = await setup({ cloud: own });
    const admin = await login(server, 'ops@dreidas.test', 'admin-pass-1');
    const bad = await call(server, 'PUT', `/v1/admin/inventory/sources/${env.sourceId}/sync-rules`, admin, { minSeenPercent: 150 });
    expect(bad.status).toBe(400);
    const ok = await call(server, 'PUT', `/v1/admin/inventory/sources/${env.sourceId}/sync-rules`, admin, { minSeenPercent: 70 });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).toContain('"minSeenPercent":70');
    expect((await own.cloud.db.one('SELECT sync_rules FROM inventory_sources WHERE source_id = $1', [env.sourceId]))!['sync_rules']).toMatchObject({ minSeenPercent: 70 });
  });

  it('without a scheduler the run-now endpoint answers 503 SYNC_NOT_RUNNING', async () => {
    const env = await setup();
    const admin = await login(plain, 'ops@dreidas.test', 'admin-pass-1');
    const res = await call(plain, 'POST', `/v1/admin/inventory/sources/${env.sourceId}/run`, admin, {});
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).toContain('SYNC_NOT_RUNNING');
  });
});

// Everything above runs real HTTP against local servers; give the longer scenarios room.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
