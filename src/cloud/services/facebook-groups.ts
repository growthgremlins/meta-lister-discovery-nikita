import { z } from 'zod';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { JOIN_GROUP_STATES, parseFacebookGroupUrl, type JoinGroupState } from '../../shared/protocol.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { isUniqueViolation, type Db, type Row } from '../db/db.js';
import { assertTenantAccess, audit, iso, notFound, parseOr400 } from './util.js';

/*
 * The dealership's Facebook groups (task pil-phase1-saves-groups-cloud, owner decision D49; migration 0032).
 *
 * During warm-up Phase 1 each Facebook account of the dealership joins these groups (JOIN_GROUP jobs queued by the
 * listing planner's Phase 1 pass, listing-planner/phase1.ts). A group is named by a Facebook group address
 * (parseFacebookGroupUrl in src/shared/protocol.ts) and an optional name.
 *  - Any staff member of the tenant reads the list; a platform admin or that tenant's tenant_admin adds, renames and
 *    removes (403 ADMIN_ONLY for an operator). Another tenant's dealership or group is 404 NOT_FOUND.
 *  - Removing deactivates (the row and its join states stay); adding the same group again re-activates the same row.
 *    One group per dealership is listed once, compared without case (409 GROUP_ALREADY_LISTED).
 *  - Changes are audited FACEBOOK_GROUP_ADDED, FACEBOOK_GROUP_RENAMED and FACEBOOK_GROUP_REMOVED.
 *  - recordGroupJoin keeps the last join state per account and group, from a VERIFIED JOIN_GROUP or its reconciliation.
 * Nothing here talks to Facebook; nothing about a group's members or admins is stored.
 */

export const MAX_GROUP_NAME = 120;
/** At most this many groups (active or not) per dealership. */
export const MAX_GROUPS_PER_DEALERSHIP = 200;

export interface GroupJoinView {
  account_id: string;
  state: JoinGroupState;
  updated_at: string;
  last_job_id: string | null;
}

export interface FacebookGroupView {
  group_id: string;
  tenant_id: string;
  dealership_id: string;
  url: string;
  group_key: string;
  name: string | null;
  added_by: string;
  added_at: string;
  active: boolean;
  /** The join state of each account that has one, oldest first. */
  joins: GroupJoinView[];
}

const NameSchema = z.string().max(MAX_GROUP_NAME);
const AddSchema = z.object({ url: z.string().max(400), name: NameSchema.nullable().optional() }).strict();
const RenameSchema = z.object({ name: NameSchema.nullable() }).strict();

/** A trimmed name, or null for none. Control characters are refused (400 BAD_GROUP_NAME), as is a blank name. */
function groupName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new HttpError(400, 'BAD_GROUP_NAME');
  const name = raw.trim();
  if (!name) throw new HttpError(400, 'BAD_GROUP_NAME');
  return name;
}

const assertMayChange = (staff: StaffPrincipal) => {
  if (staff.role !== 'platform_admin' && staff.role !== 'tenant_admin') throw new HttpError(403, 'ADMIN_ONLY');
};

async function loadDealership(tx: Db, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const dealership = await tx.one('SELECT dealership_id, tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound();
  assertTenantAccess(staff, dealership['tenant_id']);
  return dealership;
}

/** The group, locked, checked against the caller's tenant and (when given) the dealership of the request path. */
async function loadGroup(tx: Db, staff: StaffPrincipal, groupId: string, dealershipId?: string): Promise<Row> {
  const group = await tx.one('SELECT * FROM facebook_groups WHERE group_id = $1 FOR UPDATE', [groupId]);
  if (!group) throw notFound();
  assertTenantAccess(staff, group['tenant_id']);
  if (dealershipId !== undefined && group['dealership_id'] !== dealershipId) throw notFound();
  return group;
}

const joinView = (r: Row): GroupJoinView => ({
  account_id: r['account_id'],
  state: r['state'],
  updated_at: iso(r['updated_at']),
  last_job_id: r['last_job_id'] ?? null,
});

function groupView(row: Row, joins: Row[] = []): FacebookGroupView {
  return {
    group_id: row['group_id'],
    tenant_id: row['tenant_id'],
    dealership_id: row['dealership_id'],
    url: row['url'],
    group_key: row['group_key'],
    name: row['name'] ?? null,
    added_by: row['added_by'],
    added_at: iso(row['added_at']),
    active: Boolean(row['active']),
    joins: joins.map(joinView),
  };
}

async function viewOf(tx: Db, row: Row): Promise<FacebookGroupView> {
  return groupView(row, await tx.query('SELECT * FROM account_group_joins WHERE group_id = $1 ORDER BY updated_at, account_id', [row['group_id']]));
}

/** Every group of the dealership (active and removed), oldest first, with the join state of each account. */
export async function listFacebookGroups(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<FacebookGroupView[]> {
  return cloud.db.tx(async (tx) => {
    await loadDealership(tx, staff, dealershipId);
    const rows = await tx.query('SELECT * FROM facebook_groups WHERE dealership_id = $1 ORDER BY added_at, group_id', [dealershipId]);
    const joins = await tx.query(
      'SELECT j.* FROM account_group_joins j JOIN facebook_groups g ON g.group_id = j.group_id WHERE g.dealership_id = $1 ORDER BY j.updated_at, j.account_id',
      [dealershipId],
    );
    return rows.map((row) => groupView(row, joins.filter((j) => j['group_id'] === row['group_id'])));
  });
}

/**
 * Adds a group to the dealership's list ({ url, name? }), or re-activates the removed row of the same group (with the
 * address and name sent now). 400 BAD_GROUP_URL for any address that is not a Facebook group address (parseFacebookGroupUrl in src/shared/protocol.ts);
 * 409 GROUP_ALREADY_LISTED while the same group is active; 409 TOO_MANY_GROUPS past MAX_GROUPS_PER_DEALERSHIP.
 */
export async function addFacebookGroup(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, input: unknown): Promise<FacebookGroupView> {
  const parsed = parseOr400(AddSchema, input);
  return cloud.db.tx(async (tx) => {
    const dealership = await loadDealership(tx, staff, dealershipId);
    assertMayChange(staff);
    const address = parseFacebookGroupUrl(parsed.url);
    if (!address) throw new HttpError(400, 'BAD_GROUP_URL');
    const name = groupName(parsed.name);
    const existing = await tx.one('SELECT * FROM facebook_groups WHERE dealership_id = $1 AND lower(group_key) = lower($2) FOR UPDATE', [dealershipId, address.key]);
    let row: Row;
    if (existing) {
      if (existing['active']) throw new HttpError(409, 'GROUP_ALREADY_LISTED');
      row = (await tx.one(
        'UPDATE facebook_groups SET active = true, group_key = $2, url = $3, name = $4, added_by = $5, added_at = now(), updated_at = now() WHERE group_id = $1 RETURNING *',
        [existing['group_id'], address.key, address.url, name, staff.userId],
      ))!;
    } else {
      const count = await tx.one('SELECT count(*)::int AS n FROM facebook_groups WHERE dealership_id = $1', [dealershipId]);
      if (Number(count?.['n'] ?? 0) >= MAX_GROUPS_PER_DEALERSHIP) throw new HttpError(409, 'TOO_MANY_GROUPS');
      try {
        row = (await tx.one(
          `INSERT INTO facebook_groups (group_id, tenant_id, dealership_id, group_key, url, name, added_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [newId('fbg'), dealership['tenant_id'], dealershipId, address.key, address.url, name, staff.userId],
        ))!;
      } catch (err) {
        if (isUniqueViolation(err)) throw new HttpError(409, 'GROUP_ALREADY_LISTED');
        throw err;
      }
    }
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'FACEBOOK_GROUP_ADDED',
      target: row['group_id'],
      data: { dealership_id: dealershipId, url: row['url'], name: row['name'] ?? null, ...(existing ? { reactivated: true } : {}) },
    });
    return viewOf(tx, row);
  });
}

/** Renames a group ({ name }, null clears it). `dealershipId`, when given, must be the group's dealership. */
export async function renameFacebookGroup(cloud: Cloud, staff: StaffPrincipal, groupId: string, input: unknown, dealershipId?: string): Promise<FacebookGroupView> {
  const parsed = parseOr400(RenameSchema, input);
  return cloud.db.tx(async (tx) => {
    const group = await loadGroup(tx, staff, groupId, dealershipId);
    assertMayChange(staff);
    const name = groupName(parsed.name);
    const before = (group['name'] ?? null) as string | null;
    const row = (await tx.one('UPDATE facebook_groups SET name = $2, updated_at = now() WHERE group_id = $1 RETURNING *', [groupId, name]))!;
    if (before !== name) {
      await audit(tx, {
        tenantId: row['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'FACEBOOK_GROUP_RENAMED',
        target: groupId,
        data: { dealership_id: row['dealership_id'], before, after: name },
      });
    }
    return viewOf(tx, row);
  });
}

/**
 * Removes a group from the list (active false): the Phase 1 pass asks no account to join it any more. Its join states
 * stay. Removing a removed group changes nothing and writes no audit entry.
 */
export async function removeFacebookGroup(cloud: Cloud, staff: StaffPrincipal, groupId: string, dealershipId?: string): Promise<FacebookGroupView> {
  return cloud.db.tx(async (tx) => {
    const group = await loadGroup(tx, staff, groupId, dealershipId);
    assertMayChange(staff);
    if (!group['active']) return viewOf(tx, group);
    const row = (await tx.one('UPDATE facebook_groups SET active = false, updated_at = now() WHERE group_id = $1 RETURNING *', [groupId]))!;
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'FACEBOOK_GROUP_REMOVED',
      target: groupId,
      data: { dealership_id: row['dealership_id'], url: row['url'] },
    });
    return viewOf(tx, row);
  });
}

export const isJoinGroupState = (value: unknown): value is JoinGroupState => (JOIN_GROUP_STATES as readonly unknown[]).includes(value);

/**
 * Records what a JOIN_GROUP found (inside the transaction that settles the job): the account's state for the group,
 * when, and the job. The group must belong to the account's dealership (a mismatch records nothing).
 */
export async function recordGroupJoin(tx: Db, input: { account: Row; groupId: string; state: JoinGroupState; jobId: string }): Promise<void> {
  if (!isJoinGroupState(input.state)) throw new HttpError(400, 'BAD_JOIN_STATE');
  await tx.query(
    `INSERT INTO account_group_joins (account_id, group_id, tenant_id, dealership_id, state, updated_at, last_job_id)
     SELECT $1, g.group_id, g.tenant_id, g.dealership_id, $3, now(), $4 FROM facebook_groups g
      WHERE g.group_id = $2 AND g.dealership_id = $5 AND g.tenant_id = $6
     ON CONFLICT (account_id, group_id) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at, last_job_id = EXCLUDED.last_job_id`,
    [input.account['account_id'], input.groupId, input.state, input.jobId, input.account['dealership_id'], input.account['tenant_id']],
  );
}
