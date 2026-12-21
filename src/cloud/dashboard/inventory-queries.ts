import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { assertTenantAccess, notFound } from '../services/util.js';
import { tenantScope } from './queries.js';

/*
 * Read-only queries of the inventory pages that src/cloud/services/inventory-sources.ts has no function for. Scoped
 * like every dashboard query: a platform admin sees every tenant, everyone else only their own, and a single row of
 * another tenant answers "not found".
 */

export const INVENTORY_FILTERS = ['new', 'changed', 'missing', 'gone', 'in_transit', 'issues'] as const;
export type InventoryFilter = (typeof INVENTORY_FILTERS)[number];

export function inventoryFilterOf(value: string | null): InventoryFilter | null {
  return (INVENTORY_FILTERS as readonly string[]).includes(value ?? '') ? (value as InventoryFilter) : null;
}

const LIST_LIMIT = 500;

/** The caller's sources with their dealership's name. */
export async function listSourcesWithDealership(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT s.*, d.name AS dealership_name
       FROM inventory_sources s JOIN dealerships d ON d.dealership_id = s.dealership_id
      WHERE ($1::text IS NULL OR s.tenant_id = $1)
      ORDER BY d.name, s.dealership_id, s.created_at, s.source_id`,
    [tenantScope(staff)],
  );
}

/** The dealership of a row the caller may already see (a source or a run), for its name. */
export async function dealershipName(cloud: Cloud, row: Row): Promise<string> {
  const d = await cloud.db.one('SELECT name FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [row['dealership_id'], row['tenant_id']]);
  return (d?.['name'] as string | undefined) ?? '';
}

/** How many vehicles of a source are PRESENT, MISSING and GONE on it. The caller has checked the source's tenant. */
export async function sourcePresenceCounts(cloud: Cloud, source: Row): Promise<{ PRESENT: number; MISSING: number; GONE: number }> {
  const rows = await cloud.db.query('SELECT state, count(*)::int AS n FROM inventory_vehicle_state WHERE tenant_id = $1 AND source_id = $2 GROUP BY state', [
    source['tenant_id'],
    source['source_id'],
  ]);
  const counts = { PRESENT: 0, MISSING: 0, GONE: 0 };
  for (const row of rows) {
    const state = String(row['state']);
    if (state === 'PRESENT' || state === 'MISSING' || state === 'GONE') counts[state] = Number(row['n']);
  }
  return counts;
}

/**
 * What a run has written so far, counted from its stored readings by outcome. The run row's own counts are saved when
 * the run ends, so this is what a RUNNING run can show. The caller has checked the run's tenant.
 */
export async function runProgress(cloud: Cloud, run: Row): Promise<Record<string, number>> {
  const rows = await cloud.db.query('SELECT outcome, count(*)::int AS n FROM inventory_observations WHERE tenant_id = $1 AND run_id = $2 GROUP BY outcome', [
    run['tenant_id'],
    run['run_id'],
  ]);
  const progress: Record<string, number> = {};
  for (const row of rows) progress[String(row['outcome'])] = Number(row['n']);
  // Readings whose photos were left for a later read (the issue the engine attaches to them); not an outcome.
  const deferred = await cloud.db.one(
    `SELECT count(*)::int AS n FROM inventory_observations WHERE tenant_id = $1 AND run_id = $2 AND issues @> '[{"code":"PHOTOS_DEFERRED"}]'::jsonb`,
    [run['tenant_id'], run['run_id']],
  );
  progress['PHOTOS_DEFERRED'] = Number(deferred?.['n'] ?? 0);
  return progress;
}

/** The source's latest runs' state and error code, newest first: enough to tell how often in a row a read failed. */
export async function latestRunStates(cloud: Cloud, source: Row, limit: number): Promise<Row[]> {
  return cloud.db.query(
    'SELECT run_id, state, error_code, started_at, finished_at, heartbeat_at, counts, error_detail FROM inventory_sync_runs WHERE tenant_id = $1 AND source_id = $2 ORDER BY started_at DESC, run_id DESC LIMIT $3',
    [source['tenant_id'], source['source_id'], Math.max(1, Math.min(limit, 20))],
  );
}

/*
 * The latest finished run of each source decides "new" and "changed": a vehicle is new when that run created or
 * matched it, changed when that run changed its facts.
 */
const LATEST_FINISHED_RUN = `(SELECT r.run_id FROM inventory_sync_runs r
   WHERE r.source_id = st.source_id AND r.finished_at IS NOT NULL ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1)`;

const FILTER_SQL: Readonly<Record<InventoryFilter, string>> = {
  new: `EXISTS (SELECT 1 FROM vehicle_changes c WHERE c.vehicle_id = st.vehicle_id AND c.tenant_id = st.tenant_id
          AND c.kind IN ('CREATED', 'LINKED') AND c.run_id = ${LATEST_FINISHED_RUN})`,
  changed: `EXISTS (SELECT 1 FROM vehicle_changes c WHERE c.vehicle_id = st.vehicle_id AND c.tenant_id = st.tenant_id
          AND c.kind = 'UPDATED' AND c.run_id = ${LATEST_FINISHED_RUN})`,
  missing: `st.state = 'MISSING'`,
  gone: `st.state = 'GONE'`,
  in_transit: `v.status = 'IN_TRANSIT'`,
  issues: `jsonb_array_length(COALESCE(lo.issues, '[]'::jsonb)) > 0`,
};

/** Vehicles read from a source, with their presence on it and the issues of their latest reading. */
export async function listInventoryVehicles(cloud: Cloud, staff: StaffPrincipal, filter: InventoryFilter | null): Promise<Row[]> {
  return cloud.db.query(
    `SELECT st.vehicle_id, st.tenant_id, st.dealership_id, st.source_id, st.source_key, st.state, st.last_seen_at, st.missing_since,
            v.vin, v.stock_number, v.year, v.make, v.model, v.trim, v.price_cents, v.status,
            s.name AS source_name, d.name AS dealership_name, lo.issues
       FROM inventory_vehicle_state st
       JOIN vehicles v ON v.vehicle_id = st.vehicle_id AND v.tenant_id = st.tenant_id
       JOIN inventory_sources s ON s.source_id = st.source_id AND s.tenant_id = st.tenant_id
       JOIN dealerships d ON d.dealership_id = st.dealership_id
       LEFT JOIN LATERAL (
         SELECT o.issues FROM inventory_observations o
          WHERE o.source_id = st.source_id AND o.source_key = st.source_key AND o.tenant_id = st.tenant_id
          ORDER BY o.observed_at DESC, o.observation_id DESC LIMIT 1
       ) lo ON true
      WHERE ($1::text IS NULL OR st.tenant_id = $1) AND ${filter ? FILTER_SQL[filter] : 'true'}
      ORDER BY d.name, s.name, v.year DESC, v.make, v.model, st.vehicle_id
      LIMIT ${LIST_LIMIT}`,
    [tenantScope(staff)],
  );
}

/** A vehicle and, when it was read from a source, its presence there. 404 for another tenant's vehicle. */
export async function getInventoryVehicle(cloud: Cloud, staff: StaffPrincipal, vehicleId: string): Promise<{ vehicle: Row; state: Row | undefined }> {
  const vehicle = await cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]);
  if (!vehicle) throw notFound('NO_SUCH_VEHICLE');
  assertTenantAccess(staff, vehicle['tenant_id']);
  const state = await cloud.db.one(
    `SELECT st.*, s.name AS source_name FROM inventory_vehicle_state st JOIN inventory_sources s ON s.source_id = st.source_id
      WHERE st.vehicle_id = $1 AND st.tenant_id = $2`,
    [vehicleId, vehicle['tenant_id']],
  );
  return { vehicle, state };
}

/** The latest reading of a vehicle on its source. */
export async function latestObservation(cloud: Cloud, state: Row): Promise<Row | undefined> {
  return cloud.db.one(
    `SELECT * FROM inventory_observations WHERE tenant_id = $1 AND source_id = $2 AND source_key = $3
      ORDER BY observed_at DESC, observation_id DESC LIMIT 1`,
    [state['tenant_id'], state['source_id'], state['source_key']],
  );
}

/** Every recorded change of a vehicle, newest first. */
export async function listVehicleChanges(cloud: Cloud, vehicle: Row): Promise<Row[]> {
  return cloud.db.query('SELECT * FROM vehicle_changes WHERE tenant_id = $1 AND vehicle_id = $2 ORDER BY at DESC, change_id DESC LIMIT 200', [
    vehicle['tenant_id'],
    vehicle['vehicle_id'],
  ]);
}

/** Data issues last seen in this run. */
export async function listRunCandidates(cloud: Cloud, run: Row): Promise<Row[]> {
  return cloud.db.query('SELECT * FROM inventory_candidates WHERE tenant_id = $1 AND last_run_id = $2 ORDER BY source_key, candidate_id', [
    run['tenant_id'],
    run['run_id'],
  ]);
}

/** Open data issues with their source, dealership and the addresses of their latest reading. */
export async function listOpenIssues(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT c.*, s.name AS source_name, d.name AS dealership_name, o.raw_evidence
       FROM inventory_candidates c
       JOIN inventory_sources s ON s.source_id = c.source_id AND s.tenant_id = c.tenant_id
       JOIN dealerships d ON d.dealership_id = s.dealership_id
       LEFT JOIN inventory_observations o ON o.observation_id = c.last_observation_id AND o.tenant_id = c.tenant_id
      WHERE ($1::text IS NULL OR c.tenant_id = $1) AND c.state = 'OPEN'
      ORDER BY d.name, s.name, c.last_seen_at DESC, c.candidate_id
      LIMIT ${LIST_LIMIT}`,
    [tenantScope(staff)],
  );
}
