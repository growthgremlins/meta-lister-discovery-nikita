import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embeddedJson } from '../src/cloud/inventory/extract/adapters/json/embedded.js';
import { createJsonSource } from '../src/cloud/inventory/extract/adapters/json/index.js';
import { createSafeFetcher, type FetchRun, type SafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { vinCheckDigit } from '../src/cloud/inventory/normalize/vin.js';
import { runInventorySync, type SyncResult } from '../src/cloud/inventory/sync/index.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * Issue #416: the pilot cloud (embedded PGlite) logged "event loop blocked" for about 5.2 s once in every hourly read of
 * Pilot Dealer's website (about 440 vehicles). A PGlite statement is WebAssembly on the cloud's own thread, and its promise
 * settles without giving the event loop a turn, so a loop of database work with no network wait in it holds every
 * request, timer and box connection until the whole loop ends. Storing and reconciling a read's records was such a loop.
 *
 * This reads a Dealer.com site of the Pilot Dealer size (440 vehicles, 19 pages of 24, cloned from the four records of the
 * real trimmed listing page in test/fixtures/inventory/dealer-com, one of which has no price and is held as a
 * candidate) through the website_json adapter, the real safe fetcher and the sync engine, on the first read (every
 * vehicle created, photos fetched) and on the hourly read after it (every vehicle unchanged, the read the pilot logs
 * every hour). It checks that the event loop gets a turn between any two records and while the observations are
 * stored, that no stretch without a turn is anywhere near the watchdog's 5 s (a generous 1 s bound, so a slow CI
 * machine does not fail it), and that the stored result is what a read of this site stores. The turn checks count
 * turns, not time, so they do not depend on the machine. Testmarket only: the site is served on 127.0.0.1.
 */

const FIXTURE = path.resolve('test/fixtures/inventory/dealer-com');
const HOST = 'www.pilot-toyota.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const LISTING = '/all-inventory/index.htm';
const ORIGINAL = readFileSync(path.join(FIXTURE, 'site/all-inventory/index.htm/start=0.html'), 'utf8');
const DEALER_COM = JSON.parse(readFileSync(path.resolve('docs/ops/inventory-configs/dealer-com.json'), 'utf8')) as {
  embedded: { after: string };
  pagination: { limit: number };
};
const VEHICLES = 440;
const PAGE_SIZE = DEALER_COM.pagination.limit;
const PHOTOS_PER_VEHICLE = 2;
/** The fixture's second record (stock EDITED1) lists no price: every fourth vehicle is held as a candidate. */
const CANDIDATES = VEHICLES / 4;
const LISTED = VEHICLES - CANDIDATES;
/** Far under the cloud watchdog's 5 s (EVENT_LOOP_BLOCKED_MS), far over one record's work on any machine. */
const LONGEST_BLOCK_BOUND_MS = 1_000;
/** Storing the observations gives the event loop at least one turn per this many rows. */
const STORED_PER_TURN_AT_MOST = 50;
const HOUR = 3_600_000;

class FakeClock {
  t = Date.parse('2026-12-10T08:44:46Z');
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

/** A well-formed VIN (its check digit is right) for vehicle n. */
function vinFor(n: number): string {
  const body = `5TDKZ3DC0SS${String(n).padStart(6, '0')}`;
  const digit = vinCheckDigit(body);
  if (digit === null) throw new Error(`no check digit for ${body}`);
  return `${body.slice(0, 8)}${digit}${body.slice(9)}`;
}

type Doc = { WIS: { pageInfo: Record<string, unknown>; inventory: Record<string, unknown>[] } };

/** The 19 listing pages of a 440-vehicle site, keyed by path and query; everything around the vehicle list is the fixture's. */
function bigSite(origin: string): Map<string, string> {
  const cut = embeddedJson(ORIGINAL, DEALER_COM.embedded.after);
  if (!cut.ok) throw new Error(cut.problem);
  const doc = cut.doc as Doc;
  const templates = doc.WIS.inventory;
  expect(templates).toHaveLength(4);
  // The fixture's JSON is written compactly, so JSON.stringify gives back its exact text and the page around it stays.
  const json = JSON.stringify(doc);
  const at = ORIGINAL.indexOf(json);
  expect(at).toBeGreaterThan(0);
  const head = ORIGINAL.slice(0, at);
  const tail = ORIGINAL.slice(at + json.length);

  const pages = new Map<string, string>();
  for (let start = 0; start < VEHICLES; start += PAGE_SIZE) {
    const inventory: Record<string, unknown>[] = [];
    for (let n = start; n < Math.min(start + PAGE_SIZE, VEHICLES); n++) {
      const item = structuredClone(templates[n % templates.length]!);
      item['vin'] = vinFor(n);
      item['stockNumber'] = `P${String(n).padStart(5, '0')}`;
      item['status'] = 'live';
      item['link'] = `/used/Toyota/vehicle-${n}.htm`;
      item['images'] = Array.from({ length: PHOTOS_PER_VEHICLE }, (_, i) => ({ uri: `${origin}/pictures/${n}-${i}.jpg` }));
      inventory.push(item);
    }
    const page: Doc = { ...doc, WIS: { ...doc.WIS, pageInfo: { ...doc.WIS.pageInfo, totalCount: VEHICLES, pageStart: start }, inventory } };
    pages.set(`${LISTING}?start=${start}`, head + JSON.stringify(page) + tail);
  }
  return pages;
}

/** The longest stretch in which a 1 ms timer could not run: how the watchdog, a box's request or a heartbeat sees a block. */
function watchLongestBlock(): { stop(): number } {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  return {
    stop() {
      clearInterval(timer);
      return Math.round(Math.max(longest, performance.now() - last));
    },
  };
}

/** Counts turns of the event loop: one per pass through its check phase. */
function countTurns(): { readonly turns: number; stop(): void } {
  let turns = 0;
  let on = true;
  const tick = (): void => {
    turns += 1;
    if (on) setImmediate(tick);
  };
  setImmediate(tick);
  return {
    get turns() {
      return turns;
    },
    stop() {
      on = false;
    },
  };
}

/** The fetcher, noting when each listing page arrived (the last call is the read's last page). */
function noting(inner: SafeFetcher, onPage: () => void): SafeFetcher {
  return {
    startRun(source) {
      const run = inner.startRun(source);
      const noted: FetchRun = {
        fetch: async (url, kind) => {
          const page = await run.fetch(url, kind);
          onPage();
          return page;
        },
        fetchImage: (url, key) => run.fetchImage(url, key),
      };
      return noted;
    },
  };
}

let t: TestCloud;
let clock: FakeClock;
let site: DealerSite;
let sourceId: string;

const db = () => t.cloud.db;
const count = async (sql: string, params: unknown[]): Promise<number> => Number((await db().one(sql, params))!['n']);

beforeAll(async () => {
  t = await openTestCloud();
  clock = new FakeClock();
  site = await serveDealerSite(FIXTURE, { host: HOST });
  for (const [where, page] of bigSite(site.origin)) site.replacePage(where, page);
  for (let n = 0; n < VEHICLES; n++) {
    for (let i = 0; i < PHOTOS_PER_VEHICLE; i++) site.replacePage(`/pictures/${n}-${i}.jpg`, `synthetic photo ${n}-${i}`, 'image/jpeg');
  }
  sourceId = (
    await createInventorySource(
      t.cloud,
      t.admin,
      { dealershipId: t.dealershipId, kind: 'website_json', name: 'Dealer.com site (Pilot Dealer size)', baseUrl: `${site.origin}/`, authorizationNote: 'GM approved (test)', config: DEALER_COM },
      { allowTestHosts: true },
    )
  )['source_id'] as string;
}, 60_000);

afterAll(async () => {
  await site?.close();
  await t?.close();
});

interface Measured {
  run: SyncResult;
  /** The longest stretch without a timer turn during the whole read, in ms. */
  longestBlockMs: number;
  /** Event-loop turns counted when each record's reconcile began, in the source's order. */
  turnsAtRecord: number[];
  /** Turns from the last listing page's arrival to the first record's reconcile: storing the observations. */
  turnsWhileStoring: number;
}

async function measuredRead(): Promise<Measured> {
  clock.t += HOUR;
  const turns = countTurns();
  let lastPageTurns = 0;
  const fetcher = noting(
    createSafeFetcher({ contactUrl: CONTACT, resolver: dnsStub({ [HOST]: ['127.0.0.1'] }).resolve, clock, allowLoopbackForTests: LOOPBACK_FOR_TESTS, totalTimeoutMs: 5000 }),
    () => {
      lastPageTurns = turns.turns;
    },
  );
  const turnsAtRecord: number[] = [];
  const watch = watchLongestBlock();
  const run = await runInventorySync(t.cloud, sourceId, 'SCHEDULED', {
    fetcher,
    clock,
    adapters: { website_json: createJsonSource() },
    hooks: { beforeReconcile: () => void turnsAtRecord.push(turns.turns) },
  });
  // One more timer turn, so a block that ends with the run is measured too.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const longestBlockMs = watch.stop();
  turns.stop();
  return { run, longestBlockMs, turnsAtRecord, turnsWhileStoring: (turnsAtRecord[0] ?? 0) - lastPageTurns };
}

/** Pairs of neighbouring records the engine reconciled without the event loop getting a turn in between. */
function recordsWithoutATurn(turnsAtRecord: readonly number[]): number {
  let none = 0;
  for (let i = 1; i < turnsAtRecord.length; i++) if (turnsAtRecord[i] === turnsAtRecord[i - 1]) none += 1;
  return none;
}

function report(name: string, m: Measured): string {
  const { records, created, unchanged, candidates, pagesFetched } = m.run.counts;
  const pairs = `${recordsWithoutATurn(m.turnsAtRecord)} of ${m.turnsAtRecord.length - 1}`;
  return `#416 ${name}: longest block ${m.longestBlockMs} ms; turns while storing ${m.turnsWhileStoring}; record pairs without a turn ${pairs} (${JSON.stringify({ state: m.run.state, records, created, unchanged, candidates, pagesFetched })})`;
}

function expectTurns(m: Measured): void {
  expect(m.turnsAtRecord).toHaveLength(VEHICLES);
  expect(recordsWithoutATurn(m.turnsAtRecord)).toBe(0);
  expect(m.turnsWhileStoring).toBeGreaterThanOrEqual(VEHICLES / STORED_PER_TURN_AT_MOST);
  expect(m.longestBlockMs).toBeLessThan(LONGEST_BLOCK_BOUND_MS);
}

describe('a website read of the Pilot Dealer size (440 vehicles) gives the event loop turns while it stores and reconciles (#416)', () => {
  it('first read: 330 vehicles created with their photos, 110 held as candidates; a turn between any two records', async () => {
    const m = await measuredRead();
    console.log(report('first read', m));

    expect(m.run.state).toBe('SUCCEEDED');
    expect(m.run.counts).toMatchObject({
      records: VEHICLES,
      observations: VEHICLES,
      created: LISTED,
      candidates: CANDIDATES,
      updated: 0,
      unchanged: 0,
      errors: 0,
      pagesFetched: Math.ceil(VEHICLES / PAGE_SIZE),
      seen: LISTED,
      markedMissing: 0,
      markedGone: 0,
    });
    expect(await count("SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1 AND status = 'IN_STOCK' AND version = 1", [t.dealershipId])).toBe(LISTED);
    expect(
      await count('SELECT count(*) AS n FROM vehicle_photos p JOIN vehicles v USING (vehicle_id) WHERE v.dealership_id = $1 AND p.retired_at IS NULL', [t.dealershipId]),
    ).toBe(LISTED * PHOTOS_PER_VEHICLE);
    expect(await count("SELECT count(*) AS n FROM inventory_candidates WHERE source_id = $1 AND state = 'OPEN'", [sourceId])).toBe(CANDIDATES);

    expectTurns(m);
  }, 300_000);

  it('hourly read: all 440 records unchanged, no vehicle changed; a turn between any two records', async () => {
    const changesBefore = await count('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [t.dealershipId]);
    const m = await measuredRead();
    console.log(report('hourly read', m));

    expect(m.run.state).toBe('SUCCEEDED');
    expect(m.run.counts).toMatchObject({
      records: VEHICLES,
      observations: VEHICLES,
      created: 0,
      updated: 0,
      unchanged: LISTED,
      candidates: CANDIDATES,
      errors: 0,
      previous: LISTED,
      seen: LISTED,
      seenPrevious: LISTED,
      markedMissing: 0,
      markedGone: 0,
      photosDeferred: 0,
    });
    expect(await count('SELECT count(*) AS n FROM vehicle_changes WHERE dealership_id = $1', [t.dealershipId])).toBe(changesBefore);
    expect(await count("SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1 AND status = 'IN_STOCK' AND version = 1", [t.dealershipId])).toBe(LISTED);
    expect(
      await count("SELECT count(*) AS n FROM inventory_vehicle_state WHERE source_id = $1 AND state = 'PRESENT' AND last_seen_run_id = $2", [sourceId, m.run.runId]),
    ).toBe(LISTED);
    const outcomes = await db().query(
      'SELECT outcome, count(*) AS n FROM inventory_observations WHERE run_id = $1 AND reconciled_at IS NOT NULL GROUP BY outcome ORDER BY outcome',
      [m.run.runId],
    );
    expect(outcomes.map((r) => [r['outcome'], Number(r['n'])])).toEqual([
      ['CANDIDATE', CANDIDATES],
      ['UNCHANGED', LISTED],
    ]);

    expectTurns(m);
  }, 300_000);
});
