import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { assertTenantAccess, notFound } from '../services/util.js';

/*
 * Read-only queries the dashboard needs and src/cloud/services has no function for. Each one is scoped by the signed-in
 * staff member exactly like the JSON admin API: platform admins see every tenant, everyone else only their own, and a
 * single row from another tenant answers "not found".
 */

export function tenantScope(staff: StaffPrincipal): string | null {
  return staff.role === 'platform_admin' ? null : staff.tenantId;
}

export async function listDealerships(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    'SELECT dealership_id, tenant_id, name, timezone FROM dealerships WHERE ($1::text IS NULL OR tenant_id = $1) ORDER BY name, dealership_id',
    [tenantScope(staff)],
  );
}

/**
 * The caller's dealerships with the names of their ACTIVE boxes (`box_names`, a text array, possibly empty), for the
 * dealership pickers: the name alone does not tell two similarly named dealerships apart.
 */
export async function listDealershipsWithBoxes(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT d.dealership_id, d.tenant_id, d.name, d.timezone,
            COALESCE((SELECT json_agg(v.name ORDER BY v.paired_at, v.device_id) FROM devices v
                       WHERE v.dealership_id = d.dealership_id AND v.tenant_id = d.tenant_id AND v.status = 'ACTIVE'), '[]'::json) AS box_names
       FROM dealerships d WHERE ($1::text IS NULL OR d.tenant_id = $1) ORDER BY d.name, d.dealership_id`,
    [tenantScope(staff)],
  );
}

/** One dealership the caller may see, or 404 (another tenant's dealership does not exist for the caller). */
export async function getDealershipForStaff(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const dealership = await cloud.db.one('SELECT dealership_id, tenant_id, name, timezone FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  return dealership;
}

/** The ACTIVE boxes of one dealership, oldest first. The caller has checked that it may see the dealership. */
export async function listActiveBoxes(cloud: Cloud, tenantId: string, dealershipId: string): Promise<Row[]> {
  return cloud.db.query(
    `SELECT device_id, tenant_id, dealership_id, name, status, last_seen_at FROM devices
      WHERE tenant_id = $1 AND dealership_id = $2 AND status = 'ACTIVE' ORDER BY paired_at, device_id`,
    [tenantId, dealershipId],
  );
}

export async function listDevices(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT d.device_id, d.tenant_id, d.dealership_id, d.name, d.status, d.agent_version, d.protocol_version, d.last_seen_at,
            d.last_heartbeat, d.paired_at, dl.name AS dealership_name,
            EXTRACT(EPOCH FROM (now() - d.last_seen_at))::int AS seen_seconds_ago
     FROM devices d JOIN dealerships dl ON dl.dealership_id = d.dealership_id
     WHERE ($1::text IS NULL OR d.tenant_id = $1) ORDER BY d.paired_at, d.device_id`,
    [tenantScope(staff)],
  );
}

export async function getAccountForStaff(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<Row> {
  const account = await cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  return account;
}

export async function getVehicleForStaff(cloud: Cloud, staff: StaffPrincipal, vehicleId: string): Promise<Row> {
  const vehicle = await cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]);
  if (!vehicle) throw notFound('NO_SUCH_VEHICLE');
  assertTenantAccess(staff, vehicle['tenant_id']);
  return vehicle;
}

/** Facts about the current photos (retired ones left out), without the bytes. */
export async function listVehiclePhotos(cloud: Cloud, staff: StaffPrincipal, vehicle: Row): Promise<Row[]> {
  assertTenantAccess(staff, vehicle['tenant_id']);
  return cloud.db.query(
    `SELECT photo_id, position, sha256, content_type, octet_length(bytes) AS size_bytes FROM vehicle_photos
     WHERE tenant_id = $1 AND vehicle_id = $2 AND retired_at IS NULL ORDER BY position`,
    [vehicle['tenant_id'], vehicle['vehicle_id']],
  );
}

export async function getPhotoForStaff(cloud: Cloud, staff: StaffPrincipal, photoId: string): Promise<{ contentType: string; bytes: Buffer }> {
  const photo = await cloud.db.one('SELECT tenant_id, content_type, bytes FROM vehicle_photos WHERE photo_id = $1', [photoId]);
  if (!photo) throw notFound('NO_SUCH_PHOTO');
  assertTenantAccess(staff, photo['tenant_id']);
  return { contentType: photo['content_type'], bytes: Buffer.from(photo['bytes']) };
}

export async function listListings(cloud: Cloud, staff: StaffPrincipal, filter: { vehicleId?: string; listingId?: string } = {}): Promise<Row[]> {
  return cloud.db.query(
    `SELECT l.*, v.year, v.make, v.model, v.trim, v.vin, v.stock_number, v.version AS vehicle_version, v.status AS vehicle_status,
            a.display_name AS account_name
     FROM listings l JOIN vehicles v ON v.vehicle_id = l.vehicle_id JOIN accounts a ON a.account_id = l.account_id
     WHERE ($1::text IS NULL OR l.tenant_id = $1) AND ($2::text IS NULL OR l.vehicle_id = $2) AND ($3::text IS NULL OR l.listing_id = $3)
     ORDER BY l.created_at DESC, l.listing_id DESC`,
    [tenantScope(staff), filter.vehicleId ?? null, filter.listingId ?? null],
  );
}

/** "Check what happened" jobs (VERIFY_OPERATION), optionally only those checking one job. */
export async function listVerifyJobs(cloud: Cloud, staff: StaffPrincipal, filter: { targetJobId?: string } = {}): Promise<Row[]> {
  return cloud.db.query(
    `SELECT job_id, state, created_at, finished_at, result, payload->>'target_job_id' AS target_job_id FROM jobs
     WHERE kind = 'VERIFY_OPERATION' AND ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR payload->>'target_job_id' = $2)
     ORDER BY created_at, job_id`,
    [tenantScope(staff), filter.targetJobId ?? null],
  );
}

export async function getLeadForStaff(cloud: Cloud, staff: StaffPrincipal, leadId: string): Promise<Row> {
  const lead = await cloud.db.one('SELECT * FROM leads WHERE lead_id = $1', [leadId]);
  if (!lead) throw notFound('NO_SUCH_LEAD');
  assertTenantAccess(staff, lead['tenant_id']);
  return lead;
}

/** The stored messages of a lead's conversation. */
export async function listLeadMessages(cloud: Cloud, staff: StaffPrincipal, lead: Row): Promise<Row[]> {
  assertTenantAccess(staff, lead['tenant_id']);
  return cloud.db.query(
    `SELECT external_message_id, direction, body, sent_at, observed_at FROM messages
     WHERE tenant_id = $1 AND account_id = $2 AND external_thread_id = $3
     ORDER BY observed_at, sent_at NULLS LAST, message_id`,
    [lead['tenant_id'], lead['account_id'], lead['external_thread_id']],
  );
}

/** The reply jobs made for a lead. */
export async function listReplyJobs(cloud: Cloud, staff: StaffPrincipal, lead: Row): Promise<Row[]> {
  assertTenantAccess(staff, lead['tenant_id']);
  return cloud.db.query(
    `SELECT job_id, state, created_at, finished_at FROM jobs
     WHERE tenant_id = $1 AND kind = 'SEND_REPLY' AND payload->>'lead_id' = $2 ORDER BY created_at, job_id`,
    [lead['tenant_id'], lead['lead_id']],
  );
}
