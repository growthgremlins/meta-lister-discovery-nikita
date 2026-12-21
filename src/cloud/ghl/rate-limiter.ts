// The shared GHL rate limiter (spec 15, task ghl-1). One limiter for everything that uses a location's PIT: its state
// lives in ghl_rate_buckets, so every caller in every cloud process counts against the same rows.
//
// - Buckets (spec 15.2, PIT mode): burst pit:<credential_id>:loc:<locationId> (per PIT, 100 per 10 s by default) and
//   daily pitday:loc:<locationId> (shared with the dealer's other PIT integrations, 200,000 per day by default).
// - Our budget (spec 15.3): the burst cap is a share of limit_max by priority (P0 90%, P1 70%, P2 50%, P3 30%); the
//   daily cap is 10% of the daily limit.
// - acquire() is one atomic UPDATE ... RETURNING per bucket inside one short transaction of its own (G1); when either
//   bucket refuses, the transaction is rolled back and the caller is told how long to wait. The limiter never waits
//   itself, so no wait can ever happen inside a transaction: the caller sleeps, outside any transaction.
// - observe() runs after every attempt (spec 15.4): it refunds a request GHL did not count (a 429, or one that never
//   left), takes limit and window from the headers, and pauses a bucket whose remaining count reached 0.
import type { Db } from '../db/db.js';
import { openAttention } from './attention.js';
import type { LimiterHook, Priority, RateHeaders, RateScope } from './client.js';

export const BURST_SHARE: Record<Priority, number> = { 0: 0.9, 1: 0.7, 2: 0.5, 3: 0.3 };
export const DAILY_SHARE_PIT = 0.1;
const DEFAULT_BURST = { limit: 100, windowMs: 10_000 };
const DEFAULT_DAILY = { limit: 200_000, windowMs: 86_400_000 };

export const burstKey = (s: RateScope) => `pit:${s.credentialId}:loc:${s.locationId}`;
export const dailyKey = (s: RateScope) => `pitday:loc:${s.locationId}`;

class Refused extends Error {
  constructor(readonly waitMs: number) {
    super('rate bucket refused');
  }
}

interface BucketRow {
  limit_max: number;
  window_ms: number;
  window_started_at: unknown;
  used: number;
  paused_until: unknown;
}

const ms = (v: unknown): number | null => (v === null || v === undefined ? null : (v instanceof Date ? v : new Date(String(v))).getTime());

export class RateLimiter implements LimiterHook {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  private async ensure(db: Db, s: RateScope): Promise<void> {
    for (const [key, kind, d] of [
      [burstKey(s), 'burst', DEFAULT_BURST],
      [dailyKey(s), 'daily', DEFAULT_DAILY],
    ] as const) {
      await db.query(
        `INSERT INTO ghl_rate_buckets (ghl_location_id, link_id, bucket_key, kind, tenant_id, dealership_id, limit_max, window_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
        [s.locationId, s.linkId, key, kind, s.tenantId, s.dealershipId, d.limit, d.windowMs],
      );
    }
  }

  /** Takes one slot from the burst and the daily bucket, or none and the wait until a slot may free up. */
  async acquire(s: RateScope, priority: Priority): Promise<{ ok: true } | { ok: false; waitMs: number }> {
    const now = new Date(this.now());
    try {
      await this.db.tx(async (db) => {
        await this.ensure(db, s);
        await this.take(db, s, burstKey(s), 'burst', BURST_SHARE[priority], now);
        await this.take(db, s, dailyKey(s), 'daily', DAILY_SHARE_PIT, now);
      });
      return { ok: true };
    } catch (err) {
      if (err instanceof Refused) return { ok: false, waitMs: err.waitMs };
      throw err;
    }
  }

  private async take(db: Db, s: RateScope, key: string, kind: 'burst' | 'daily', share: number, now: Date): Promise<void> {
    const expired = `(window_started_at IS NULL OR window_started_at + window_ms * interval '1 millisecond' <= $5::timestamptz)`;
    const taken = await db.one(
      `UPDATE ghl_rate_buckets
          SET used = CASE WHEN ${expired} THEN 1 ELSE used + 1 END,
              window_started_at = CASE WHEN ${expired} THEN $5::timestamptz ELSE window_started_at END,
              updated_at = $5::timestamptz
        WHERE ghl_location_id = $1 AND link_id = $2 AND bucket_key = $3 AND kind = $4
          AND (paused_until IS NULL OR paused_until <= $5::timestamptz)
          AND (CASE WHEN ${expired} THEN 0 ELSE used END) < GREATEST(1, floor(limit_max * $6::float8))
        RETURNING used`,
      [s.locationId, s.linkId, key, kind, now.toISOString(), share],
    );
    if (taken) return;
    const row = await db.one<BucketRow>(
      'SELECT limit_max, window_ms, window_started_at, used, paused_until FROM ghl_rate_buckets WHERE ghl_location_id = $1 AND link_id = $2 AND bucket_key = $3 AND kind = $4',
      [s.locationId, s.linkId, key, kind],
    );
    const t = now.getTime();
    const paused = ms(row?.paused_until);
    const windowEnd = (ms(row?.window_started_at) ?? t) + Number(row?.window_ms ?? DEFAULT_BURST.windowMs);
    throw new Refused(Math.max(1, paused !== null && paused > t ? paused - t : windowEnd - t));
  }

  async observe(s: RateScope, h: RateHeaders | null, counted: boolean, status: number | null): Promise<void> {
    const now = this.now();
    const at = new Date(now).toISOString();
    let dailyExhausted: number | null = null;
    await this.db.tx(async (db) => {
      await this.ensure(db, s);
      const where = 'ghl_location_id = $1 AND link_id = $2 AND bucket_key = $3 AND kind = $4';
      const burst = [s.locationId, s.linkId, burstKey(s), 'burst'];
      const daily = [s.locationId, s.linkId, dailyKey(s), 'daily'];
      if (!counted) {
        for (const p of [burst, daily]) await db.query(`UPDATE ghl_rate_buckets SET used = GREATEST(used - 1, 0), updated_at = $5 WHERE ${where}`, [...p, at]);
      }
      if (h?.burstMax !== undefined || h?.intervalMs !== undefined || h?.burstRemaining !== undefined) {
        await db.query(
          `UPDATE ghl_rate_buckets SET
              limit_max = COALESCE($5, limit_max),
              window_ms = COALESCE($6, window_ms),
              remaining_hint = COALESCE($7, remaining_hint),
              used = CASE WHEN $5::int IS NOT NULL AND $7::int IS NOT NULL THEN GREATEST(used, $5::int - $7::int) ELSE used END,
              updated_at = $8
            WHERE ${where}`,
          [...burst, positive(h.burstMax), positive(h.intervalMs), h.burstRemaining ?? null, at],
        );
      }
      // The full window: the interval header gives the window's length, not the time left (spec 15.4).
      if (h?.burstRemaining === 0 || (status === 429 && h?.dailyRemaining !== 0)) {
        const pause = new Date(now + (h?.intervalMs ?? DEFAULT_BURST.windowMs)).toISOString();
        await db.query(`UPDATE ghl_rate_buckets SET paused_until = GREATEST(COALESCE(paused_until, $5::timestamptz), $5::timestamptz) WHERE ${where}`, [...burst, pause]);
      }
      if (h?.dailyLimit !== undefined || h?.dailyRemaining !== undefined) {
        await db.query(
          `UPDATE ghl_rate_buckets SET limit_max = COALESCE($5, limit_max), remaining_hint = COALESCE($6, remaining_hint), updated_at = $7 WHERE ${where}`,
          [...daily, positive(h.dailyLimit), h.dailyRemaining ?? null, at],
        );
      }
      if (h?.dailyRemaining === 0) {
        dailyExhausted = h.dailyResetMs ?? DEFAULT_DAILY.windowMs;
        const pause = new Date(now + dailyExhausted).toISOString();
        await db.query(`UPDATE ghl_rate_buckets SET paused_until = $5::timestamptz WHERE ${where}`, [...daily, pause]);
        await openAttention(
          db,
          s,
          'GHL_RATE_DAILY_EXHAUSTED',
          'The GHL daily request limit of this location is used up; GHL calls wait until it resets.',
          { reset_ms: dailyExhausted },
        );
      }
    });
  }

  /** The bucket rows of one scope, for tests and the status view. */
  async buckets(s: RateScope): Promise<{ bucket_key: string; kind: string; limit_max: number; window_ms: number; used: number; remaining_hint: number | null; paused_until: string | null }[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT bucket_key, kind, limit_max, window_ms, used, remaining_hint, paused_until FROM ghl_rate_buckets
        WHERE ghl_location_id = $1 AND link_id = $2 AND tenant_id = $3 ORDER BY kind, bucket_key`,
      [s.locationId, s.linkId, s.tenantId],
    );
    return rows.map((r) => ({
      bucket_key: String(r['bucket_key']),
      kind: String(r['kind']),
      limit_max: Number(r['limit_max']),
      window_ms: Number(r['window_ms']),
      used: Number(r['used']),
      remaining_hint: r['remaining_hint'] === null ? null : Number(r['remaining_hint']),
      paused_until: r['paused_until'] === null ? null : new Date(ms(r['paused_until'])!).toISOString(),
    }));
  }
}

function positive(v: number | undefined): number | null {
  return v !== undefined && v > 0 && v <= 2_147_483_647 ? v : null;
}
