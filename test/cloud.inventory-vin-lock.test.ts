import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud } from '../src/cloud/context.js';
import type { Db } from '../src/cloud/db/db.js';
import { runInventorySync } from '../src/cloud/inventory/sync/index.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { createSyncedVehicle, createVehicle, lockVin, VIN_LOCK_CLASS } from '../src/cloud/services/vehicles.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { fixedRecords, inTx, isSameVinRead, isVehicleInsert, isVinLock, LOCK_VIN, lockRecord, offlineFetcher, watchDb, type Statement } from './helpers/vin-lock.js';

/*
 * Issue #468 (concurrency audit R3, part of #452): one vehicle per VIN when two syncs of one dealership, or a sync and a
 * staff create, meet. Every path that may create a vehicle takes the per-VIN advisory lock (lockVin) in its own
 * transaction before it reads or writes vehicles of that VIN. PGlite runs one transaction at a time, so the race itself
 * is shown on real Postgres (test/cloud.pg-vin-lock.test.ts); here the order of the statements proves where the lock
 * is taken, and pg_locks proves it is a real lock on (dealership, VIN). Synthetic data only.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t?.close();
});

let dealerCount = 0;
let sourceCount = 0;

async function newDealership(): Promise<string> {
  return (await createDealership(t.cloud, t.tenantId, `VIN Lock Motors ${++dealerCount}`))['dealership_id'] as string;
}

async function newSource(dealershipId: string): Promise<string> {
  const source = await createInventorySource(
    t.cloud,
    t.admin,
    {
      dealershipId,
      kind: 'website_structured',
      name: `Website ${++sourceCount}`,
      baseUrl: `https://site-${sourceCount}.vin-lock.test/`,
      authorizationNote: 'GM approved reading our own public inventory pages (synthetic test dealership)',
      config: {},
    },
    { allowTestHosts: true },
  );
  return source['source_id'] as string;
}

/**
 * The granted advisory locks of the lock's class, on any connection. Test files and the tests in a file run one at a
 * time, so inside a transaction these are that transaction's own (this file also runs on Postgres under test:pg).
 */
async function heldVinLocks(db: Db): Promise<{ objid: number }[]> {
  return db.query<{ objid: number }>(
    `SELECT objid::bigint AS objid FROM pg_locks
     WHERE locktype = 'advisory' AND classid = $1::int8::oid AND objsubid = 2 AND granted
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    [VIN_LOCK_CLASS],
  );
}

/** Every advisory-lock class number (7314xxx) written in src/, by file. */
function lockClassesInSource(): Map<number, string[]> {
  const found = new Map<number, string[]>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        for (const [n] of readFileSync(full, 'utf8').matchAll(/\b7314\d{3}\b/g)) {
          const files = found.get(Number(n)) ?? [];
          files.push(path.relative(process.cwd(), full).split(path.sep).join('/'));
          found.set(Number(n), files);
        }
      }
    }
  };
  walk(path.resolve('src'));
  return found;
}

/** The statement just before the first one `is` matches, in the same transaction; fails when there is none. */
function statementBefore(log: readonly Statement[], is: (sql: string) => boolean): { before: Statement; at: Statement } {
  const index = log.findIndex((s) => is(s.sql));
  expect(index, 'the statement under test ran').toBeGreaterThanOrEqual(0);
  expect(index, 'a statement ran before it').toBeGreaterThan(0);
  const at = log[index]!;
  const before = log[index - 1]!;
  expect(at.tx, 'it ran inside a transaction').not.toBeNull();
  expect(before.tx, 'the statement before it is in the same transaction').toBe(at.tx);
  return { before, at };
}

function expectVinLock(s: Statement, dealershipId: string, vin: string): void {
  expect(isVinLock(s.sql, VIN_LOCK_CLASS), `expected the per-VIN lock, got: ${s.sql.slice(0, 120)}`).toBe(true);
  expect(s.params).toEqual([dealershipId, vin]);
}

describe('lockVin: a transaction-scoped advisory lock on (dealership, VIN)', () => {
  it('uses its own two-key class, which no other advisory lock in src/ uses', () => {
    // One-key locks (migrations 7314001, tenancy.ts's hashtext keys) never meet a two-key lock; the other two-key classes
    // are 7314002 (single cloud, #459), 7314024 (assistant config) and 7314035 (dealership fields).
    expect(VIN_LOCK_CLASS).toBe(7314468);
    expect(new Set(lockClassesInSource().get(VIN_LOCK_CLASS))).toEqual(new Set(['src/cloud/services/vehicles.ts']));
  });

  it('is held until the transaction ends, and keys on the dealership and the upper-case VIN', async () => {
    const db = t.cloud.db;
    const dealershipId = await newDealership();
    const other = await newDealership();
    const keyOf = async (dealer: string, vin: string): Promise<number> =>
      db.tx(async (tx) => {
        expect(await heldVinLocks(tx)).toEqual([]);
        await lockVin(tx, dealer, vin);
        const held = await heldVinLocks(tx);
        expect(held).toHaveLength(1);
        // Taken again in the same transaction (the sync's create after its read): no wait, still one lock.
        await lockVin(tx, dealer, vin);
        expect(await heldVinLocks(tx)).toHaveLength(1);
        return Number(held[0]!.objid);
      });
    const upper = await keyOf(dealershipId, LOCK_VIN);
    expect(await heldVinLocks(db), 'released at commit').toEqual([]);
    expect(await keyOf(dealershipId, ` ${LOCK_VIN.toLowerCase()} `)).toBe(upper);
    expect(await keyOf(other, LOCK_VIN)).not.toBe(upper);
    expect(await keyOf(dealershipId, '1FTFW1E85RFA12345')).not.toBe(upper);
  });

  it('is released when the transaction rolls back', async () => {
    const db = t.cloud.db;
    await expect(
      db.tx(async (tx) => {
        await lockVin(tx, t.dealershipId, LOCK_VIN);
        expect(await heldVinLocks(tx)).toHaveLength(1);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await heldVinLocks(db)).toEqual([]);
  });
});

describe('every vehicle create takes the lock before it reads or writes vehicles of that VIN', () => {
  it('the sync engine: right before its same-VIN read, and again (in the same transaction) before its INSERT', async () => {
    const dealershipId = await newDealership();
    const sourceA = await newSource(dealershipId);
    const sourceB = await newSource(dealershipId);
    const watched = watchDb(t.cloud.db);
    const cloud: Cloud = { ...t.cloud, db: watched.db };

    const first = await runInventorySync(cloud, sourceA, 'MANUAL', {
      fetcher: offlineFetcher(),
      adapters: fixedRecords([lockRecord({ vin: LOCK_VIN, stockNumber: 'A100' })]),
    });
    expect(first).toMatchObject({ state: 'SUCCEEDED', counts: { created: 1, conflicts: 0 } });
    const read = statementBefore(watched.log, isSameVinRead);
    expectVinLock(read.before, dealershipId, LOCK_VIN);
    expect(read.at.params).toEqual([dealershipId, LOCK_VIN]);
    const insert = statementBefore(inTx(watched.log, read.at.tx), isVehicleInsert);
    expectVinLock(insert.before, dealershipId, LOCK_VIN);

    // The other source of the same dealership lists the same VIN with another stock number: the lock comes first, and
    // the read then finds the vehicle, so the record is held as an IDENTITY_CONFLICT instead of a second vehicle.
    watched.log.length = 0;
    const second = await runInventorySync(cloud, sourceB, 'MANUAL', {
      fetcher: offlineFetcher(),
      adapters: fixedRecords([lockRecord({ vin: LOCK_VIN, stockNumber: 'B200' })]),
    });
    expect(second).toMatchObject({ state: 'SUCCEEDED', counts: { created: 0, conflicts: 1 } });
    expectVinLock(statementBefore(watched.log, isSameVinRead).before, dealershipId, LOCK_VIN);
    expect(watched.log.some((s) => isVehicleInsert(s.sql))).toBe(false);

    const vehicles = await t.cloud.db.query('SELECT stock_number FROM vehicles WHERE dealership_id = $1 AND upper(vin) = $2', [dealershipId, LOCK_VIN]);
    expect(vehicles).toEqual([{ stock_number: 'A100' }]);
    const candidates = await t.cloud.db.query<{ source_id: string; issues: { code: string }[] }>(
      'SELECT source_id, issues FROM inventory_candidates WHERE dealership_id = $1 AND state = $2',
      [dealershipId, 'OPEN'],
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.source_id).toBe(sourceB);
    expect(candidates[0]!.issues.map((i) => i.code)).toEqual(['IDENTITY_CONFLICT']);
  });

  it('the staff create (createVehicle): first in its transaction, before the INSERT, on the VIN as stored', async () => {
    const dealershipId = await newDealership();
    const watched = watchDb(t.cloud.db);
    const created = await createVehicle({ ...t.cloud, db: watched.db }, t.admin, {
      dealershipId,
      vin: ` ${LOCK_VIN.toLowerCase()} `,
      stockNumber: 'S300',
      year: 2019,
      make: 'Subaru',
      model: 'Outback',
      mileage: 41_250,
      priceCents: 2_349_500,
    });
    expect(created['vin']).toBe(LOCK_VIN);
    const insert = statementBefore(watched.log, isVehicleInsert);
    expectVinLock(insert.before, dealershipId, LOCK_VIN);
    expect(inTx(watched.log, insert.at.tx)[0], 'the lock is the first statement of the transaction').toBe(insert.before);
  });

  it('the sync create (createSyncedVehicle): before its INSERT, whoever calls it', async () => {
    const dealershipId = await newDealership();
    const sourceId = await newSource(dealershipId);
    // A run of the source to name in the change row (an empty read creates nothing).
    const { runId } = await runInventorySync(t.cloud, sourceId, 'MANUAL', { fetcher: offlineFetcher(), adapters: fixedRecords([]) });
    const watched = watchDb(t.cloud.db);
    await watched.db.tx((tx) =>
      createSyncedVehicle(
        tx,
        { tenantId: t.tenantId, dealershipId },
        { vin: LOCK_VIN, stockNumber: 'C400', year: 2019, make: 'Subaru', model: 'Outback', trim: '', mileage: 41_250, priceCents: 2_349_500, description: '' },
        [],
        { sourceId, runId, at: new Date('2026-12-11T12:00:00Z'), reason: 'issue #468 test' },
      ),
    );
    expectVinLock(statementBefore(watched.log, isVehicleInsert).before, dealershipId, LOCK_VIN);
  });
});
