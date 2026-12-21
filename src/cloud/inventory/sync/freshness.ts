import { syncRulesOf } from './rules.js';

/*
 * Freshness of a source's inventory, for the listing planner: a stale source's vehicles should not be published or
 * re-published on facts nobody has confirmed recently.
 */

function timeOf(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value !== '') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/**
 * True when the source's inventory cannot be trusted as current: it never synced successfully, its last success is
 * older than staleAfterIntervals (default 2) refresh intervals, or its last run failed or was held (last_error_code is
 * set; a SUCCEEDED run clears it). Takes an inventory_sources row.
 */
export function isSourceStale(source: Record<string, unknown>, now: number | Date): boolean {
  const last = timeOf(source['last_success_at']);
  if (last === null) return true;
  if (source['last_error_code'] !== null && source['last_error_code'] !== undefined) return true;
  const minutes = Number(source['refresh_interval_minutes']);
  if (!Number.isFinite(minutes) || minutes <= 0) return true;
  const rules = syncRulesOf(source['sync_rules']);
  const nowMs = now instanceof Date ? now.getTime() : now;
  return nowMs - last > rules.staleAfterIntervals * minutes * 60_000;
}

/** What a vehicle page may not have said for its sighting to vouch for a new listing: sold, or about to be. */
const NOT_FOR_SALE = new Set(['SOLD', 'PENDING_SALE']);
/** Run holds that mean the read itself looked wrong (engine.ts): no car of that read vouches for a new listing. */
const SUSPECT_READ = new Set(['MASS_DISAPPEARANCE_HOLD', 'MASS_REMOVAL_HOLD']);

/**
 * #444, creates only: true when the vehicle's own record was read within the source's freshness window
 * (staleAfterIntervals refresh intervals, the same age a SUCCEEDED run is trusted for) and that read did not show it sold
 * or sale pending. A run cut short (a bot challenge part-way, a rate limit) leaves the source unhealthy, yet every car it
 * did read was confirmed then. A sold page in an incomplete run is only stamped as seen, never applied (engine.ts), so
 * the sighting's availability is checked here. Never true after a MASS_DISAPPEARANCE_HOLD or MASS_REMOVAL_HOLD: that read
 * looked wrong.
 *
 * Takes the planner's inventory row: the source's columns plus the vehicle's last_seen_at and last_seen_availability.
 */
export function isRecordFreshForCreate(inventory: Record<string, unknown>, now: number | Date): boolean {
  if (SUSPECT_READ.has(String(inventory['last_error_code']))) return false;
  if (NOT_FOR_SALE.has(String(inventory['last_seen_availability']))) return false;
  const seen = timeOf(inventory['last_seen_at']);
  if (seen === null) return false;
  const minutes = Number(inventory['refresh_interval_minutes']);
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  const rules = syncRulesOf(inventory['sync_rules']);
  const nowMs = now instanceof Date ? now.getTime() : now;
  return nowMs - seen <= rules.staleAfterIntervals * minutes * 60_000;
}

/** A RUNNING sync run whose heartbeat is older than this is dead: recovery abandons it (engine.ts). */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10 * 60_000;

/**
 * True while a source's FIRST import is under way: it has never had a finished run (no SUCCEEDED, PARTIAL or FAILED
 * run, no last success, no last error) and a run of it is RUNNING with a fresh heartbeat. The engine commits vehicles
 * one by one, so the planner may list the complete ones while the import (which can take hours of photo downloads) goes
 * on. A run that stops heartbeating is no longer trusted, even before recovery marks it ABANDONED.
 *
 * `lastFinishedRunState` is the state of the source's latest SUCCEEDED, PARTIAL or FAILED run (null when it has none);
 * `runningHeartbeatAt` is the heartbeat of its RUNNING run (null when none is running).
 */
export function isFirstImportRunning(
  source: Record<string, unknown>,
  lastFinishedRunState: unknown,
  runningHeartbeatAt: unknown,
  now: number | Date,
  heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
): boolean {
  if (lastFinishedRunState !== null && lastFinishedRunState !== undefined) return false;
  if (timeOf(source['last_success_at']) !== null) return false;
  if (source['last_error_code'] !== null && source['last_error_code'] !== undefined) return false;
  const beat = timeOf(runningHeartbeatAt);
  if (beat === null) return false;
  const nowMs = now instanceof Date ? now.getTime() : now;
  return nowMs - beat <= heartbeatTimeoutMs;
}
