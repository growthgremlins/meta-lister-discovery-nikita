import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { DEFAULT_LISTING_POLICY } from '../services/listing-planner/index.js';
import { assertTenantAccess } from '../services/util.js';
import { tenantScope } from './queries.js';

/*
 * Read-only queries of the listing, exception, account, device and policy pages (task dsh-2-listing-exception-pages).
 * Every list is scoped like the JSON admin API: `($1::text IS NULL OR tenant_id = $1)`, so a platform admin sees every
 * tenant and everyone else only their own. Nothing here changes a row.
 */

/** The plans table shows at most this many rows, newest change first. */
export const MAX_PLAN_ROWS = 200;
/** The exceptions page shows at most this many rows per section. */
export const MAX_EXCEPTION_ROWS = 100;

export interface PlanFilter {
  state?: string;
  intent?: string;
  dealershipId?: string;
  listingId?: string;
  states?: readonly string[];
}

/** Listing plans with their vehicle, account and the newest job of their business operation. */
export async function listPlans(cloud: Cloud, staff: StaffPrincipal, filter: PlanFilter = {}, limit = MAX_PLAN_ROWS): Promise<Row[]> {
  return cloud.db.query(
    `SELECT p.plan_id, p.tenant_id, p.dealership_id, p.vehicle_id, p.account_id, p.listing_id, p.intent, p.state, p.hold_reasons,
            p.operation_id, p.vehicle_version, p.created_at, p.updated_at, p.queued_at, p.finished_at,
            v.year, v.make, v.model, v.trim, v.vin, v.stock_number, v.mileage, v.condition, a.display_name AS account_name, dl.name AS dealership_name,
            j.job_id, j.state AS job_state, j.kind AS job_kind
     FROM listing_plans p
       JOIN vehicles v ON v.vehicle_id = p.vehicle_id
       JOIN dealerships dl ON dl.dealership_id = p.dealership_id
       LEFT JOIN accounts a ON a.account_id = p.account_id
       LEFT JOIN LATERAL (SELECT job_id, state, kind FROM jobs WHERE operation_id = p.operation_id
                          ORDER BY created_at DESC, job_id DESC LIMIT 1) j ON p.operation_id IS NOT NULL
     WHERE ($1::text IS NULL OR p.tenant_id = $1) AND ($2::text IS NULL OR p.state = $2) AND ($3::text IS NULL OR p.intent = $3)
       AND ($4::text IS NULL OR p.dealership_id = $4) AND ($5::text IS NULL OR p.listing_id = $5)
       AND ($6::text[] IS NULL OR p.state = ANY($6::text[]))
     ORDER BY p.updated_at DESC, p.plan_id DESC LIMIT $7`,
    [
      tenantScope(staff),
      filter.state ?? null,
      filter.intent ?? null,
      filter.dealershipId ?? null,
      filter.listingId ?? null,
      filter.states ? [...filter.states] : null,
      limit,
    ],
  );
}

/** Every job that acted on one listing (its creates, updates, retirements), oldest first. */
export async function listListingJobs(cloud: Cloud, staff: StaffPrincipal, listing: Row): Promise<Row[]> {
  assertTenantAccess(staff, listing['tenant_id']);
  return cloud.db.query(
    `SELECT job_id, kind, state, attempt_no, failure_reason, created_at, finished_at FROM jobs
     WHERE tenant_id = $1 AND target_key = $2 ORDER BY created_at, job_id`,
    [listing['tenant_id'], `listing:${listing['listing_id']}`],
  );
}

/** Open UPDATE and RETIRE work per listing: an open plan, or a job that has not finished. */
export async function pendingListingWork(cloud: Cloud, staff: StaffPrincipal): Promise<Map<string, { intent: string; state: string; jobId: string | null }[]>> {
  const rows = await cloud.db.query(
    `SELECT p.listing_id, p.intent, p.state, (SELECT job_id FROM jobs WHERE operation_id = p.operation_id ORDER BY created_at DESC, job_id DESC LIMIT 1) AS job_id
     FROM listing_plans p
     WHERE ($1::text IS NULL OR p.tenant_id = $1) AND p.listing_id IS NOT NULL AND p.intent IN ('UPDATE', 'RETIRE')
       AND p.state IN ('PROPOSED', 'HELD', 'QUEUED')
     UNION ALL
     SELECT substr(j.target_key, 9), CASE j.kind WHEN 'UPDATE_LISTING' THEN 'UPDATE' ELSE 'RETIRE' END, j.state, j.job_id
     FROM jobs j
     WHERE ($1::text IS NULL OR j.tenant_id = $1) AND j.kind IN ('UPDATE_LISTING', 'RETIRE_LISTING')
       AND j.state IN ('QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN')
       AND NOT EXISTS (SELECT 1 FROM listing_plans p WHERE p.operation_id = j.operation_id AND p.state IN ('PROPOSED', 'HELD', 'QUEUED'))
     ORDER BY 1, 2`,
    [tenantScope(staff)],
  );
  const byListing = new Map<string, { intent: string; state: string; jobId: string | null }[]>();
  for (const r of rows) {
    const id = String(r['listing_id']);
    byListing.set(id, [...(byListing.get(id) ?? []), { intent: String(r['intent']), state: String(r['state']), jobId: r['job_id'] ?? null }]);
  }
  return byListing;
}

/** Per account: listings that are not retired, creates started in the last 24 hours and the first create ever. */
export async function accountLoads(cloud: Cloud, staff: StaffPrincipal): Promise<Map<string, Row>> {
  const rows = await cloud.db.query(
    `WITH creates AS (
       SELECT o.account_id,
              COALESCE((SELECT min(p.queued_at) FROM listing_plans p WHERE p.operation_id = o.operation_id), o.created_at) AS started_at
       FROM business_operations o
       WHERE ($1::text IS NULL OR o.tenant_id = $1) AND o.kind = 'CREATE_LISTING' AND o.state <> 'CANCELLED'
     )
     SELECT a.account_id,
            (SELECT count(*)::int FROM listings l WHERE l.account_id = a.account_id AND l.status <> 'RETIRED') AS open_listings,
            (SELECT count(*)::int FROM creates c WHERE c.account_id = a.account_id AND c.started_at >= now() - interval '24 hours') AS creates_in_window,
            (SELECT min(c.started_at) FROM creates c WHERE c.account_id = a.account_id) AS first_create_at
     FROM accounts a WHERE ($1::text IS NULL OR a.tenant_id = $1)`,
    [tenantScope(staff)],
  );
  return new Map(rows.map((r) => [String(r['account_id']), r]));
}

/** The listing policy of every dealership in scope; a dealership without a stored row gets the defaults. */
export async function policiesByDealership(cloud: Cloud, staff: StaffPrincipal): Promise<Map<string, Row>> {
  const rows = await cloud.db.query(
    `SELECT d.dealership_id, d.tenant_id, d.name AS dealership_name, p.assignment_strategy, p.pinned_account_id, p.listings_per_vehicle,
            p.max_open_listings_per_account, p.daily_create_cap_per_account, p.ramp_initial_daily_cap, p.ramp_step, p.ramp_step_days,
            p.updated_at, (p.dealership_id IS NOT NULL) AS stored
     FROM dealerships d LEFT JOIN listing_policies p ON p.dealership_id = d.dealership_id
     WHERE ($1::text IS NULL OR d.tenant_id = $1) ORDER BY d.name, d.dealership_id`,
    [tenantScope(staff)],
  );
  return new Map(
    rows.map((r) => [
      String(r['dealership_id']),
      r['stored'] ? r : { ...r, ...DEFAULT_LISTING_POLICY, dealership_id: r['dealership_id'], tenant_id: r['tenant_id'], dealership_name: r['dealership_name'] },
    ]),
  );
}

/** Jobs in one state (FAILED or UNKNOWN), newest change first. */
export async function listJobsInState(cloud: Cloud, staff: StaffPrincipal, state: 'FAILED' | 'UNKNOWN', limit = MAX_EXCEPTION_ROWS): Promise<Row[]> {
  return cloud.db.query(
    `SELECT j.job_id, j.kind, j.state, j.account_id, j.failure_reason, j.result->>'code' AS result_code, j.result->'inbox_layout' AS inbox_layout, j.updated_at, j.finished_at, a.display_name AS account_name
     FROM jobs j JOIN accounts a ON a.account_id = j.account_id
     WHERE ($1::text IS NULL OR j.tenant_id = $1) AND j.state = $2 ORDER BY j.updated_at DESC, j.job_id DESC LIMIT $3`,
    [tenantScope(staff), state, limit],
  );
}

/** Open data issues (inventory candidates) with the name of their source. */
export async function listOpenCandidates(cloud: Cloud, staff: StaffPrincipal, limit = MAX_EXCEPTION_ROWS): Promise<Row[]> {
  return cloud.db.query(
    `SELECT c.candidate_id, c.source_id, c.vin, c.stock_number, c.issues, c.last_seen_at, s.name AS source_name
     FROM inventory_candidates c JOIN inventory_sources s ON s.source_id = c.source_id
     WHERE ($1::text IS NULL OR c.tenant_id = $1) AND c.state = 'OPEN' ORDER BY c.last_seen_at DESC, c.candidate_id LIMIT $2`,
    [tenantScope(staff), limit],
  );
}
