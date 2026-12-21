import type { Db, Row } from '../../src/cloud/db/db.js';
import { createSafeFetcher, type SafeFetcher } from '../../src/cloud/inventory/fetch/index.js';
import { missing, observed, type ExtractedVehicle, type InventorySource } from '../../src/cloud/inventory/model.js';

/*
 * Shared by test/cloud.inventory-vin-lock.test.ts (PGlite) and test/cloud.pg-vin-lock.test.ts (real Postgres), issue
 * #468: complete records served by a source that fetches nothing, and a Db view that records every statement and can
 * stop a transaction right after a chosen one. Synthetic data only: no dealership website, no Facebook.
 */

/** A VIN with a valid check digit (the ridgeline-motors fixture's Outback). */
export const LOCK_VIN = '4S4BSANC6K3212345';

/** The engine's same-VIN read (src/cloud/inventory/sync/engine.ts, applyNew). */
export const isSameVinRead = (sql: string) => sql.trimStart().startsWith('SELECT * FROM vehicles WHERE dealership_id = $1 AND vin = $2');
/** The INSERT of either vehicle create in src/cloud/services/vehicles.ts. */
export const isVehicleInsert = (sql: string) => /^\s*INSERT INTO vehicles\s*\(/.test(sql);
/** The per-VIN advisory lock (lockVin in src/cloud/services/vehicles.ts). */
export const isVinLock = (sql: string, lockClass: number) => sql.includes(`pg_advisory_xact_lock(${lockClass},`);

/** A complete used-car record as an adapter returns it, with no photo, so a run fetches nothing at all. */
export function lockRecord(input: { vin: string; stockNumber: string; year?: number; make?: string; model?: string }): ExtractedVehicle {
  return {
    sourceKey: `stock:${input.stockNumber}`,
    vehicle: {
      vin: observed(input.vin),
      stockNumber: observed(input.stockNumber),
      year: observed(input.year ?? 2019),
      make: observed(input.make ?? 'Subaru'),
      model: observed(input.model ?? 'Outback'),
      trim: observed('2.5i Premium'),
      condition: observed('USED'),
      mileage: observed(41_250),
      priceCents: observed(2_349_500),
      features: missing(),
      description: observed('Synthetic test vehicle.'),
      exteriorColor: missing(),
      interiorColor: missing(),
      photos: observed([]),
      sourceUrl: missing(),
      availability: observed('AVAILABLE'),
      observedAt: '2026-12-11T12:00:00.000Z',
    },
    evidence: { urls: [] },
  };
}

/** A website_structured adapter that returns these records as a complete read of the source, without fetching. */
export function fixedRecords(records: readonly ExtractedVehicle[]): { website_structured: InventorySource<unknown> } {
  return {
    website_structured: {
      kind: 'website_structured',
      validateConfig: (raw) => ({ ok: true, config: raw }),
      run: async () => ({ vehicles: structuredClone([...records]), errors: [], pagesFetched: 1, complete: true }),
    },
  };
}

/** A fetcher with no contact address: it opens no connection, so nothing here can reach a network. */
export function offlineFetcher(): SafeFetcher {
  return createSafeFetcher({});
}

/** One statement as the watched Db ran it. tx: the transaction it ran in (1, 2, ...), or null outside one. */
export interface Statement {
  tx: number | null;
  sql: string;
  params: unknown[];
}

/**
 * A view of `inner` that records every statement in `log` and, when `pauseAfter` is given, stops the FIRST statement
 * that matches it (inside a transaction) after it ran, until release() is called. Only that one transaction waits; the
 * rest of the view runs as usual.
 */
export function watchDb(inner: Db, options: { pauseAfter?: (sql: string) => boolean } = {}) {
  const log: Statement[] = [];
  let txCount = 0;
  let pausedOnce = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let markPaused!: () => void;
  const paused = new Promise<void>((resolve) => (markPaused = resolve));

  const view = (base: Db, tx: number | null): Db => {
    const run = async <R>(sql: string, params: unknown[] | undefined, call: () => Promise<R>): Promise<R> => {
      log.push({ tx, sql, params: params ?? [] });
      const result = await call();
      if (tx !== null && !pausedOnce && options.pauseAfter?.(sql)) {
        pausedOnce = true;
        markPaused();
        await released;
      }
      return result;
    };
    const db: Db = {
      kind: base.kind,
      query: <R = Row>(sql: string, params?: unknown[]) => run(sql, params, () => base.query<R>(sql, params)),
      one: <R = Row>(sql: string, params?: unknown[]) => run(sql, params, () => base.one<R>(sql, params)),
      exec: (sql: string) => run(sql, undefined, () => base.exec(sql)),
      tx: <R>(fn: (db: Db) => Promise<R>): Promise<R> => (tx !== null ? fn(db) : base.tx((inside) => fn(view(inside, ++txCount)))),
      close: () => base.close(),
    };
    return db;
  };

  return { db: view(inner, null), log, paused, release };
}

/** The statements of one transaction, in order. */
export const inTx = (log: readonly Statement[], tx: number | null) => log.filter((s) => s.tx === tx);
