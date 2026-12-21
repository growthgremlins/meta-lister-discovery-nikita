// T-G08: the shared GHL rate limiter (spec 15), against PGlite and the localhost fake GHL server (SIMULATED).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LookupFunction } from 'node:net';
import { GhlClient, type RateScope } from '../src/cloud/ghl/client.js';
import { AccessToken } from '../src/cloud/ghl/crypto.js';
import { RateLimiter, burstKey, dailyKey } from '../src/cloud/ghl/rate-limiter.js';
import { openAttentionFor } from '../src/cloud/ghl/attention.js';
import type { Db } from '../src/cloud/db/db.js';
import { newId } from '../src/shared/ids.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

let t: TestCloud;
let fake: FakeGhl;
let seq = 0;

beforeAll(async () => {
  t = await openTestCloud();
  fake = await startFakeGhl({ locations: twoLocations(), burstMax: 100, intervalMs: 10_000 });
});
afterAll(async () => {
  await fake.close();
  await t.close();
});

/** A link row on a fresh synthetic location, and the rate scope of a credential id on it. */
async function scope(locationId = `locRate${++seq}`): Promise<RateScope> {
  // One live link per dealership: retire the previous test's link first, even when that test failed.
  await t.cloud.db.query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE dealership_id = $1", [t.dealershipId]);
  const linkId = newId('gll');
  await t.cloud.db.query(
    `INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, created_by)
     VALUES ($1, $2, $3, $4, 'sandbox', $5)`,
    [linkId, t.tenantId, t.dealershipId, locationId, t.admin.userId],
  );
  return { tenantId: t.tenantId, dealershipId: t.dealershipId, linkId, locationId, credentialId: newId('gcr') };
}

async function disable(s: RateScope): Promise<void> {
  await t.cloud.db.query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE link_id = $1", [s.linkId]);
}

async function takeAll(l: RateLimiter, s: RateScope, priority: 0 | 1 | 2 | 3, max = 200): Promise<number> {
  let n = 0;
  while (n < max && (await l.acquire(s, priority)).ok) n += 1;
  return n;
}

describe('T-G08: shared rate limiter', () => {
  it('caps each priority at its share of the burst limit (P0 90, P1 70, P2 50, P3 30 of 100)', async () => {
    const now = 1_000_000;
    for (const [priority, cap] of [
      [0, 90],
      [1, 70],
      [2, 50],
      [3, 30],
    ] as const) {
      const s = await scope();
      const l = new RateLimiter(t.cloud.db, () => now);
      expect(await takeAll(l, s, priority)).toBe(cap);
      const refused = await l.acquire(s, priority);
      expect(refused).toEqual({ ok: false, waitMs: 10_000 }); // until the window that started at `now` ends
      // A higher priority still has room in the same window; a lower one has none.
      if (priority > 0) expect((await l.acquire(s, 0)).ok).toBe(true);
      await disable(s);
    }
  });

  it('starts a new window once the old one has ended', async () => {
    let now = 5_000_000;
    const s = await scope();
    const l = new RateLimiter(t.cloud.db, () => now);
    expect(await takeAll(l, s, 3)).toBe(30);
    now += 4_000;
    expect(await l.acquire(s, 3)).toEqual({ ok: false, waitMs: 6_000 });
    now += 6_000;
    expect((await l.acquire(s, 3)).ok).toBe(true);
    const burst = (await l.buckets(s)).find((b) => b.kind === 'burst')!;
    expect(burst.used).toBe(1);
    await disable(s);
  });

  it('is shared: two limiters (two cloud processes) on the same database count against the same rows', async () => {
    const now = 7_000_000;
    const s = await scope();
    const a = new RateLimiter(t.cloud.db, () => now);
    const b = new RateLimiter(t.cloud.db, () => now);
    let n = 0;
    for (let i = 0; i < 40; i += 1) if ((await (i % 2 ? a : b).acquire(s, 3)).ok) n += 1;
    expect(n).toBe(30);
    const buckets = await a.buckets(s);
    expect(buckets.map((x) => [x.kind, x.bucket_key, x.used])).toEqual([
      ['burst', burstKey(s), 30],
      ['daily', dailyKey(s), 30],
    ]);
    await disable(s);
  });

  it('takes limit and window from the headers, pauses on Remaining 0 for the full interval, and refunds what GHL did not count', async () => {
    let now = 9_000_000;
    const s = await scope();
    const l = new RateLimiter(t.cloud.db, () => now);
    expect((await l.acquire(s, 1)).ok).toBe(true);
    await l.observe(s, { burstMax: 20, burstRemaining: 10, intervalMs: 2_000, dailyLimit: 1_000, dailyRemaining: 990 }, true, 200);
    let [burst, daily] = await l.buckets(s);
    expect(burst).toMatchObject({ limit_max: 20, window_ms: 2_000, used: 10, remaining_hint: 10 }); // GHL saw 10 used
    expect(daily).toMatchObject({ limit_max: 1_000, remaining_hint: 990, used: 1 });

    // Not counted (a 429, or a request that never left): the slot comes back.
    expect((await l.acquire(s, 0)).ok).toBe(true);
    await l.observe(s, null, false, null);
    [burst, daily] = await l.buckets(s);
    expect(burst!.used).toBe(10);
    expect(daily!.used).toBe(1);

    // Remaining 0: paused for the whole interval, even for P0.
    await l.observe(s, { burstMax: 20, burstRemaining: 0, intervalMs: 2_000 }, true, 200);
    expect(await l.acquire(s, 0)).toEqual({ ok: false, waitMs: 2_000 });
    now += 2_000;
    expect((await l.acquire(s, 0)).ok).toBe(true);

    // A 429 without headers: refunded (GHL did not count it) and the burst bucket is paused for a full default window.
    const before = (await l.buckets(s))[0]!.used;
    await l.observe(s, null, false, 429);
    expect((await l.buckets(s))[0]!.used).toBe(before - 1);
    expect(await l.acquire(s, 0)).toEqual({ ok: false, waitMs: 10_000 });
    await disable(s);
  });

  it('caps the daily bucket at 10% in PIT mode and opens GHL_RATE_DAILY_EXHAUSTED when GHL reports none left', async () => {
    let now = 20_000_000;
    const s = await scope();
    const l = new RateLimiter(t.cloud.db, () => now);
    await l.acquire(s, 0);
    await l.observe(s, { dailyLimit: 50, dailyRemaining: 49 }, true, 200); // our share: 5 of 50
    let n = 1;
    for (let i = 0; i < 20; i += 1) {
      now += 10_000; // a fresh burst window each time, so only the daily cap can refuse
      if ((await l.acquire(s, 0)).ok) n += 1;
    }
    expect(n).toBe(5);

    await l.observe(s, { dailyLimit: 50, dailyRemaining: 0, dailyResetMs: 3_600_000 }, true, 200);
    expect(await l.acquire(s, 0)).toEqual({ ok: false, waitMs: 3_600_000 });
    const open = await openAttentionFor(t.cloud.db, s);
    expect(open.map((a) => a.kind)).toEqual(['GHL_RATE_DAILY_EXHAUSTED']);
    // Seen again: still one open item.
    await l.observe(s, { dailyLimit: 50, dailyRemaining: 0, dailyResetMs: 3_500_000 }, true, 200);
    expect((await openAttentionFor(t.cloud.db, s)).length).toBe(1);
    await disable(s);
  });

  it('G1: never waits inside a transaction and never sends HTTP inside one', async () => {
    // Wrap the database so every transaction is counted while it is open.
    let openTx = 0;
    const db = t.cloud.db;
    const counted: Db = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'tx') {
          return async <T>(fn: (inner: Db) => Promise<T>) => {
            openTx += 1;
            try {
              return await target.tx(fn);
            } finally {
              openTx -= 1;
            }
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const l = new RateLimiter(counted, () => 30_000_000);
    const txDuringConnect: number[] = [];
    // The lookup runs when the socket connects: proof of where the HTTP request happens.
    const lookup = ((_host: string, opts: unknown, cb: (...a: unknown[]) => void) => {
      txDuringConnect.push(openTx);
      if ((opts as { all?: boolean }).all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
      else cb(null, '127.0.0.1', 4);
    }) as unknown as LookupFunction;
    const sleeps: number[] = [];
    const client = new GhlClient({
      simulatorBaseUrl: `http://localhost:${fake.port}`,
      lookup,
      limiter: l,
      sleep: async () => {
        sleeps.push(openTx);
      },
    });
    const s = await scope('locFakeAlpha01');
    const ctx = {
      locationId: s.locationId,
      tokenLocationId: s.locationId,
      token: new AccessToken('pit-fake-alpha-0000000001'),
      tokenKind: 'Location' as const,
      rate: s,
      priority: 3 as const,
    };
    for (let i = 0; i < 3; i += 1) {
      const out = await client.call('E-04', { path: { locationId: s.locationId } }, ctx);
      expect(out.kind).toBe('OK');
    }
    expect(txDuringConnect.length).toBeGreaterThanOrEqual(1);
    expect(txDuringConnect.every((n) => n === 0)).toBe(true);
    expect(sleeps.every((n) => n === 0)).toBe(true);

    // When the limiter refuses, the client is told how long to wait; the limiter itself returns at once.
    const before = fake.requests.length;
    const refuser = new RateLimiter(counted, () => 30_000_000);
    for (let i = 0; i < 40; i += 1) await refuser.acquire(s, 3);
    const started = Date.now();
    const out = await new GhlClient({ simulatorBaseUrl: fake.url, limiter: refuser, readRetry: { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 } }).call(
      'E-04',
      { path: { locationId: s.locationId } },
      ctx,
    );
    expect(out).toMatchObject({ kind: 'RATE_LIMITED', source: 'local' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.requests.length).toBe(before);
    await disable(s);
  });
});
