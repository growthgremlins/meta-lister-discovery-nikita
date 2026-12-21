import { z } from 'zod';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { isUniqueViolation, type Db, type Row } from '../db/db.js';
import { activePause } from './controls.js';
import { FACEBOOK_PLATFORM, facebookPostingAccountIds, facebookPostingOn, setFacebookPosting } from './facebook-posting.js';
import { storeReadyConfirmed } from './store-ready.js';
import { assertTenantAccess, audit, iso, notFound, parseOr400 } from './util.js';

/*
 * The multi-account Facebook pilot and its unattended policy (task pil-4a, owner decision D40; migration 0023).
 *
 *  - The pilot accounts are the Facebook accounts whose posting switch is on (facebook-posting.ts, D47; before D47 the
 *    1 to 4 ids of META_LISTER_PILOT_FACEBOOK_ACCOUNT(S)). No cap. A CREATE_LISTING for a pilot account always needs
 *    the vehicle to be assigned to that account (pilot_assignments, by hand or by pil-4f auto-assign), so two pilot
 *    accounts never list the same car by accident.
 *  - Each pilot account has a policy. SUPERVISED (the default) keeps the pil-3 rule: staff ask, and every create,
 *    update, retire and reply needs an owner approval of its exact payload. UNATTENDED lets the system principal (the
 *    listing planner, the inbox scheduler) queue the allowed kinds without a per-action approval, only when:
 *      the cloud runs with META_LISTER_PILOT_UNATTENDED=enabled, AND the account's policy row is UNATTENDED with an
 *      acceptance_ref naming the passed acceptance evidence, AND the kind is allowed, AND it is inside the active hours
 *      (dealership time zone), AND the day's ramp limit and the hourly reply limit are not used up, AND neither the
 *      dealership nor the platform is paused (controls.ts, ops-3), AND the account is READY (account pause, M10).
 *    Staff work is never unattended: it always needs the approval.
 *  - Every change of an assignment or a policy is audited. No message text and no secret is stored or audited.
 *  - pil-4c: wider limits on an UNATTENDED policy return it to SUPERVISED unless a platform admin brings a new
 *    acceptance_ref (setPilotPolicy); a dealership or platform pause refuses new pilot work at request time in both
 *    modes, before an approval is used (pilot-gate.ts consumePilotApproval); an assignment left on an account taken
 *    off the pilot list can still be ended (endPilotAssignment), and nothing else.
 * The limits are configuration, not a universal quota (D11): the default policy allows nothing unattended.
 * SIMULATED only until a supervised live run: nothing here proves how Facebook treats any rate of actions.
 */

/**
 * The kinds a policy may allow: the ones that change something on Facebook (pilot-gate.ts APPROVAL_KINDS), plus the
 * warm-up Phase 1 kinds SAVE_LISTING and JOIN_GROUP (D49, admitted only for the system principal).
 */
export const POLICY_KINDS = ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY', 'SAVE_LISTING', 'JOIN_GROUP'] as const;
export type PolicyKind = (typeof POLICY_KINDS)[number];

export const MAX_RAMP_DAYS = 60;
export const MAX_DAILY_LIMIT = 500;
/** D48: at most this many posting windows a day. */
export const MAX_WINDOWS = 4;
/** D48: the longest minimum gap between two new listings (a week). */
export const MAX_GAP_MINUTES = 10_080;

/** The pilot accounts now: every account whose Facebook posting switch is on (D47), read from the database. */
export async function pilotAccountIds(db: Db): Promise<readonly string[]> {
  return facebookPostingAccountIds(db);
}

/** What the system principal carries to open the unattended path. Absent: the system principal never gets Facebook work. */
export interface SystemPilot {
  accountIds: readonly string[];
  /** META_LISTER_PILOT_UNATTENDED=enabled at start. */
  unattended: boolean;
  /**
   * META_LISTER_PILOT_AUTO_ASSIGN=enabled at start (pil-4f): the listing planner may assign an unassigned vehicle to an
   * eligible UNATTENDED pilot account. Acts only together with `unattended`.
   */
  autoAssign: boolean;
  /** The clock the limits are counted with (tests inject one). */
  now: () => Date;
}

/**
 * The accounts are read when it is made (the start of a planner run or an inbox report); the admission reads the switch
 * again. Inside a transaction pass it as `db` (PGlite runs one transaction at a time, so a read on the root would wait).
 */
export const systemPilot = async (cloud: Cloud, now: () => Date = () => new Date(), db: Db = cloud.db): Promise<SystemPilot> => ({
  accountIds: await pilotAccountIds(db),
  unattended: cloud.config.pilotUnattended,
  autoAssign: cloud.config.pilotAutoAssign,
  now,
});

/** Passed to consumePilotApproval by the request paths. Absent means the pil-3 staff rule and nothing more. */
export interface PilotRequest {
  requester: 'staff' | 'system';
  /** A CREATE_LISTING needs an ACTIVE assignment of the vehicle to the account. */
  assignmentsRequired: boolean;
  now: () => Date;
}

/** D47: a Facebook CREATE_LISTING always needs the vehicle assigned to that account, as with the pil-4a list. */
export const staffPilotRequest = (): PilotRequest => ({
  requester: 'staff',
  assignmentsRequired: true,
  now: () => new Date(),
});

export const systemPilotRequest = (pilot: SystemPilot): PilotRequest => ({ requester: 'system', assignmentsRequired: true, now: pilot.now });

// ---------------------------------------------------------------------------------------------------------------
// Time in the dealership's zone.

const formats = new Map<string, Intl.DateTimeFormat>();

/** The local calendar day (as a day number) and minute of the day of `at` in time zone `tz`. */
export function localTime(at: Date, tz: string): { day: number; minute: number } {
  let format = formats.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formats.set(tz, format);
  }
  const p = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
  return { day: Date.UTC(Number(p['year']), Number(p['month']) - 1, Number(p['day'])) / 86_400_000, minute: Number(p['hour']) * 60 + Number(p['minute']) };
}

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

// ---------------------------------------------------------------------------------------------------------------
// Assignments.

/** Refuses a CREATE_LISTING of a vehicle that is not assigned (ACTIVE) to this account: 409 VEHICLE_NOT_ASSIGNED. */
export async function assertVehicleAssigned(tx: Db, account: Row, vehicleId: string): Promise<void> {
  const row = await tx.one("SELECT 1 FROM pilot_assignments WHERE account_id = $1 AND vehicle_id = $2 AND status = 'ACTIVE'", [account['account_id'], vehicleId]);
  if (!row) throw new HttpError(409, 'VEHICLE_NOT_ASSIGNED');
}

/** The same check from a CREATE_LISTING operation (target key listing:<id>). */
export async function assertListingAssigned(tx: Db, account: Row, operation: Row): Promise<void> {
  const listingId = String(operation['target_key']).replace(/^listing:/, '');
  const listing = await tx.one('SELECT vehicle_id FROM listings WHERE listing_id = $1', [listingId]);
  if (!listing) throw new HttpError(409, 'VEHICLE_NOT_ASSIGNED');
  await assertVehicleAssigned(tx, account, listing['vehicle_id']);
}

/**
 * Loads a pilot account for an admin change: 404 across tenants, 403 ADMIN_ONLY for an operator, 409
 * NOT_A_PILOT_ACCOUNT unless the account is a facebook_marketplace account whose posting switch is on (D47).
 * `removedAllowed` (pil-4c, ending an assignment only) also accepts a Facebook account whose switch is off.
 */
async function loadPilotAccountForAdmin(tx: Db, cloud: Cloud, staff: StaffPrincipal, accountId: string, removedAllowed = false): Promise<Row> {
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR KEY SHARE', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  const listed = await facebookPostingOn(tx, account['account_id']);
  if (account['platform'] !== 'facebook_marketplace' || (!listed && !removedAllowed)) {
    throw new HttpError(409, 'NOT_A_PILOT_ACCOUNT');
  }
  return account;
}

/** A short note (1 to 300 characters after trimming), or 400 with `code`. */
function noteText(value: unknown, code: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 1 || text.length > 300) throw new HttpError(400, code);
  return text;
}

export interface AssignmentView {
  assignment_id: string;
  tenant_id: string;
  dealership_id: string;
  vehicle_id: string;
  account_id: string;
  status: string;
  allow_duplicate: boolean;
  note: string | null;
  assigned_by: string;
  assigned_at: string;
  ended_by: string | null;
  ended_at: string | null;
}

const assignmentView = (r: Row): AssignmentView => ({
  assignment_id: r['assignment_id'],
  tenant_id: r['tenant_id'],
  dealership_id: r['dealership_id'],
  vehicle_id: r['vehicle_id'],
  account_id: r['account_id'],
  status: r['status'],
  allow_duplicate: r['allow_duplicate'] === true,
  note: r['note'] ?? null,
  assigned_by: r['assigned_by'],
  assigned_at: iso(r['assigned_at']),
  ended_by: r['ended_by'] ?? null,
  ended_at: r['ended_at'] ? iso(r['ended_at']) : null,
});

/**
 * Assigns a vehicle to a pilot account. Asking again for the same pair returns the ACTIVE row (created false). A
 * vehicle with an ACTIVE assignment elsewhere is refused (409 VEHICLE_ALREADY_ASSIGNED) unless a platform admin sets
 * allowDuplicate with a note.
 */
export async function assignPilotVehicle(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { accountId: string; vehicleId: string; note?: string; allowDuplicate?: boolean },
): Promise<{ created: boolean; assignment: AssignmentView }> {
  const note = input.note === undefined ? null : noteText(input.note, 'BAD_NOTE');
  if (input.allowDuplicate === true) {
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    if (note === null) throw new HttpError(400, 'NOTE_REQUIRED');
  }
  try {
    return await cloud.db.tx(async (tx) => {
      const account = await loadPilotAccountForAdmin(tx, cloud, staff, input.accountId);
      const vehicle = await tx.one('SELECT vehicle_id, dealership_id FROM vehicles WHERE vehicle_id = $1 FOR KEY SHARE', [input.vehicleId]);
      if (!vehicle || vehicle['dealership_id'] !== account['dealership_id']) throw notFound('NO_SUCH_VEHICLE');
      const same = await tx.one("SELECT * FROM pilot_assignments WHERE account_id = $1 AND vehicle_id = $2 AND status = 'ACTIVE'", [account['account_id'], input.vehicleId]);
      if (same) return { created: false, assignment: assignmentView(same) };
      if (input.allowDuplicate !== true) {
        const other = await tx.one("SELECT 1 FROM pilot_assignments WHERE dealership_id = $1 AND vehicle_id = $2 AND status = 'ACTIVE'", [account['dealership_id'], input.vehicleId]);
        if (other) throw new HttpError(409, 'VEHICLE_ALREADY_ASSIGNED');
      }
      const row = (await tx.one(
        `INSERT INTO pilot_assignments (assignment_id, tenant_id, dealership_id, vehicle_id, account_id, status, allow_duplicate, note, assigned_by)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7, $8) RETURNING *`,
        [newId('pas'), account['tenant_id'], account['dealership_id'], input.vehicleId, account['account_id'], input.allowDuplicate === true, note, staff.userId],
      ))!;
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'PILOT_VEHICLE_ASSIGNED',
        target: row['assignment_id'],
        data: { account_id: account['account_id'], vehicle_id: input.vehicleId, allow_duplicate: input.allowDuplicate === true, note },
      });
      return { created: true, assignment: assignmentView(row) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'VEHICLE_ALREADY_ASSIGNED'); // a concurrent assignment won
    throw err;
  }
}

/**
 * Ends an ACTIVE assignment (kept as ENDED). New creates of that vehicle for that account are then refused. pil-4c: it
 * also works on an account that is no longer in the pilot setting (the one action allowed there), so an assignment
 * left behind stops blocking the vehicle; the audit says whether the account was still listed.
 */
export async function endPilotAssignment(cloud: Cloud, staff: StaffPrincipal, input: { assignmentId: string; note?: string }): Promise<AssignmentView> {
  const note = input.note === undefined ? null : noteText(input.note, 'BAD_NOTE');
  return cloud.db.tx(async (tx) => {
    const found = await tx.one('SELECT account_id FROM pilot_assignments WHERE assignment_id = $1', [input.assignmentId]);
    if (!found) throw notFound('NO_SUCH_ASSIGNMENT');
    const account = await loadPilotAccountForAdmin(tx, cloud, staff, found['account_id'], true);
    const listed = await facebookPostingOn(tx, account['account_id']);
    const row = await tx.one(
      "UPDATE pilot_assignments SET status = 'ENDED', ended_by = $2, ended_at = now() WHERE assignment_id = $1 AND status = 'ACTIVE' RETURNING *",
      [input.assignmentId, staff.userId],
    );
    if (!row) throw new HttpError(409, 'ASSIGNMENT_NOT_ACTIVE');
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'PILOT_VEHICLE_UNASSIGNED',
      target: row['assignment_id'],
      data: { account_id: row['account_id'], vehicle_id: row['vehicle_id'], note, account_listed: listed },
    });
    return assignmentView(row);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Policies.

const RampDaySchema = z.record(z.enum(POLICY_KINDS), z.number().int().min(0).max(MAX_DAILY_LIMIT));

/** One window of dealership-local time, 07:00-10:00 (24:00 may end one). */
const WINDOW = '([01]\\d|2[0-3]):[0-5]\\d-(([01]\\d|2[0-3]):[0-5]\\d|24:00)';

export const PolicyLimitsSchema = z
  .object({
    allowed_kinds: z.array(z.enum(POLICY_KINDS)).max(POLICY_KINDS.length).optional(),
    daily_ramp: z.array(RampDaySchema).max(MAX_RAMP_DAYS).optional(),
    replies_per_hour: z.number().int().min(0).max(MAX_DAILY_LIMIT).optional(),
    /** One window (09:00-18:00) or, since D48, up to MAX_WINDOWS separated by commas (07:00-10:00,17:00-19:00). */
    active_hours: z
      .string()
      .regex(new RegExp(`^${WINDOW}(\\s*,\\s*${WINDOW}){0,${MAX_WINDOWS - 1}}$`), 'active hours look like 09:00-18:00 or 07:00-10:00,17:00-19:00')
      .optional(),
    /** D48: the posting windows as a list, ['07:00-10:00', '12:00-13:00', '17:00-19:00']. Not together with active_hours. */
    active_windows: z
      .array(z.string().regex(new RegExp(`^${WINDOW}$`), 'a window looks like 07:00-10:00'))
      .min(1)
      .max(MAX_WINDOWS)
      .optional(),
    /** D48: at most this many new listings in any 60 minutes; null removes the cap. */
    creates_per_hour: z.number().int().min(0).max(MAX_DAILY_LIMIT).nullable().optional(),
    /** D48: the minimum minutes between two new listings per ramp day (the last entry holds); [] removes the gap. */
    create_gap_minutes: z.array(z.number().int().min(0).max(MAX_GAP_MINUTES)).max(MAX_RAMP_DAYS).optional(),
  })
  .strict();
export type PolicyLimits = z.infer<typeof PolicyLimitsSchema>;

export interface PolicyView {
  account_id: string;
  tenant_id: string;
  dealership_id: string;
  mode: 'SUPERVISED' | 'UNATTENDED';
  /** True only when the global setting is on and the row is UNATTENDED with an acceptance_ref. */
  unattended_effective: boolean;
  global_unattended_setting: boolean;
  allowed_kinds: PolicyKind[];
  daily_ramp: Partial<Record<PolicyKind, number>>[];
  replies_per_hour: number;
  /** The posting windows joined by commas: 09:00-18:00, or since D48 07:00-10:00,12:00-13:00,17:00-19:00. */
  active_hours: string;
  /** The same windows as a list (one entry for a single window). */
  active_windows: string[];
  /** At most this many new listings in any 60 minutes; null: no cap (D48). */
  creates_per_hour: number | null;
  /** The minimum minutes between two new listings per ramp day, the last entry holding; empty: no gap (D48). */
  create_gap_minutes: number[];
  time_zone: string;
  activated_by: string | null;
  activated_at: string | null;
  acceptance_ref: string | null;
  updated_by: string | null;
  updated_at: string | null;
  assignments: AssignmentView[];
}

const DEFAULT_FROM = 540;
const DEFAULT_TO = 1080;

/** A posting window in dealership-local minutes of the day, `from` included, `to` excluded. */
export interface PostingWindow {
  from: number;
  to: number;
}

const minuteOf = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
const windowText = (w: PostingWindow) => `${hhmm(w.from)}-${hhmm(w.to)}`;

/**
 * The windows of a policy row: its active_windows when it stores any (D48), otherwise the single window of
 * active_from_minute/active_to_minute (09:00-18:00 without a row), as before D48.
 */
export function policyWindows(row: Row | null | undefined): PostingWindow[] {
  const stored = (row?.['active_windows'] ?? []) as PostingWindow[];
  if (stored.length > 0) return stored.map((w) => ({ from: Number(w.from), to: Number(w.to) }));
  return [{ from: Number(row?.['active_from_minute'] ?? DEFAULT_FROM), to: Number(row?.['active_to_minute'] ?? DEFAULT_TO) }];
}

/** True when local minute `minute` falls inside one of `windows`. */
export const insideWindows = (windows: readonly PostingWindow[], minute: number): boolean => windows.some((w) => minute >= w.from && minute < w.to);

/** Parses and checks window texts: each must end after it starts and none may overlap (touching is fine); sorted. */
function checkedWindows(texts: readonly string[]): PostingWindow[] {
  const windows = texts.map((text) => {
    const [a, b] = text.split('-');
    const w = { from: minuteOf(a!), to: minuteOf(b!) };
    if (!(w.to > w.from)) throw new HttpError(400, 'BAD_ACTIVE_HOURS', `the window ${text} must end after it starts`);
    return w;
  });
  if (windows.length > MAX_WINDOWS) throw new HttpError(400, 'BAD_ACTIVE_HOURS', `at most ${MAX_WINDOWS} windows`);
  windows.sort((x, y) => x.from - y.from);
  for (let i = 1; i < windows.length; i++) {
    if (windows[i]!.from < windows[i - 1]!.to) throw new HttpError(400, 'BAD_ACTIVE_HOURS', 'the windows overlap');
  }
  return windows;
}

async function policyView(tx: Db, cloud: Cloud, account: Row): Promise<PolicyView> {
  const row = await tx.one('SELECT * FROM pilot_policies WHERE account_id = $1', [account['account_id']]);
  const dealership = (await tx.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [account['dealership_id']]))!;
  const assignments = await tx.query("SELECT * FROM pilot_assignments WHERE account_id = $1 AND status = 'ACTIVE' ORDER BY assigned_at, assignment_id", [account['account_id']]);
  const mode = (row?.['mode'] ?? 'SUPERVISED') as 'SUPERVISED' | 'UNATTENDED';
  const acceptance = (row?.['acceptance_ref'] ?? null) as string | null;
  return {
    account_id: account['account_id'],
    tenant_id: account['tenant_id'],
    dealership_id: account['dealership_id'],
    mode,
    unattended_effective: cloud.config.pilotUnattended && mode === 'UNATTENDED' && Boolean(acceptance?.trim()),
    global_unattended_setting: cloud.config.pilotUnattended,
    allowed_kinds: (row?.['allowed_kinds'] ?? []) as PolicyKind[],
    daily_ramp: (row?.['daily_ramp'] ?? []) as Partial<Record<PolicyKind, number>>[],
    replies_per_hour: Number(row?.['replies_per_hour'] ?? 0),
    active_hours: policyWindows(row).map(windowText).join(','),
    active_windows: policyWindows(row).map(windowText),
    creates_per_hour: row?.['creates_per_hour'] === null || row?.['creates_per_hour'] === undefined ? null : Number(row['creates_per_hour']),
    create_gap_minutes: ((row?.['create_gap_minutes'] ?? []) as unknown[]).map(Number),
    time_zone: dealership['timezone'],
    activated_by: row?.['activated_by'] ?? null,
    activated_at: row?.['activated_at'] ? iso(row['activated_at']) : null,
    acceptance_ref: acceptance,
    updated_by: row?.['updated_by'] ?? null,
    updated_at: row?.['updated_at'] ? iso(row['updated_at']) : null,
    assignments: assignments.map(assignmentView),
  };
}

/** The account's policy (the SUPERVISED default when no row exists) and its ACTIVE assignments. */
export async function getPilotPolicy(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<PolicyView> {
  return cloud.db.tx(async (tx) => policyView(tx, cloud, await loadPilotAccountForAdmin(tx, cloud, staff, accountId)));
}

const ensurePolicyRow = (tx: Db, account: Row, staffId: string) =>
  tx.query(
    `INSERT INTO pilot_policies (account_id, tenant_id, dealership_id, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO NOTHING`,
    [account['account_id'], account['tenant_id'], account['dealership_id'], staffId],
  );

const limitsOf = (v: PolicyView) => ({
  allowed_kinds: v.allowed_kinds,
  daily_ramp: v.daily_ramp,
  replies_per_hour: v.replies_per_hour,
  active_hours: v.active_hours,
  creates_per_hour: v.creates_per_hour,
  create_gap_minutes: v.create_gap_minutes,
});

/** The limit of `kind` on ramp day `day` (1-based): the last entry holds for later days; no entry means 0. */
export const rampLimit = (ramp: readonly Partial<Record<PolicyKind, number>>[], day: number, kind: PolicyKind): number =>
  ramp.length === 0 ? 0 : (ramp[Math.min(day, ramp.length) - 1]![kind] ?? 0);

/** The minimum gap in minutes between two creates on ramp day `day` (1-based): the last entry holds; none means 0 (D48). */
export const createGapMinutes = (gaps: readonly number[], day: number): number => (gaps.length === 0 ? 0 : Number(gaps[Math.min(day, gaps.length) - 1]));

const capOf = (row: Row): number | null => (row['creates_per_hour'] === null || row['creates_per_hour'] === undefined ? null : Number(row['creates_per_hour']));
const gapsOf = (row: Row): number[] => ((row['create_gap_minutes'] ?? []) as unknown[]).map(Number);

/**
 * True when the policy row `after` lets more through than `before` (pil-4c, D48): a kind added, a reply limit raised, a
 * minute of the day newly inside a posting window, any day's ramp limit of any kind raised, the hourly cap on creates
 * raised or removed, or any day's gap between creates shortened or removed. Comparing every day up to the longer list
 * covers the later days too, because the last entry of each list holds from there on.
 */
export function limitsWidened(before: Row, after: Row): boolean {
  const kindsBefore = before['allowed_kinds'] as string[];
  if ((after['allowed_kinds'] as string[]).some((k) => !kindsBefore.includes(k))) return true;
  if (Number(after['replies_per_hour']) > Number(before['replies_per_hour'])) return true;
  const windowsBefore = policyWindows(before);
  const windowsAfter = policyWindows(after);
  for (let minute = 0; minute < 1440; minute++) {
    if (insideWindows(windowsAfter, minute) && !insideWindows(windowsBefore, minute)) return true;
  }
  const rampBefore = before['daily_ramp'] as Partial<Record<PolicyKind, number>>[];
  const rampAfter = after['daily_ramp'] as Partial<Record<PolicyKind, number>>[];
  for (let day = 1; day <= Math.max(rampBefore.length, rampAfter.length); day++) {
    if (POLICY_KINDS.some((kind) => rampLimit(rampAfter, day, kind) > rampLimit(rampBefore, day, kind))) return true;
  }
  const capBefore = capOf(before);
  const capAfter = capOf(after);
  if (capBefore !== null && (capAfter === null || capAfter > capBefore)) return true;
  const gapsBefore = gapsOf(before);
  const gapsAfter = gapsOf(after);
  for (let day = 1; day <= Math.max(gapsBefore.length, gapsAfter.length, 1); day++) {
    if (createGapMinutes(gapsAfter, day) < createGapMinutes(gapsBefore, day)) return true;
  }
  return false;
}

const PolicyChangeSchema = PolicyLimitsSchema.extend({ acceptance_ref: z.string().optional() }).strict();

/**
 * Changes the limits (any subset of them). Audited with the limits before and after.
 *
 * pil-4c (D40, the gradual limits stay under the activation): on an UNATTENDED policy, a change that lets more through
 * (limitsWidened) returns the policy to SUPERVISED, audited PILOT_UNATTENDED_OFF with reason LIMITS_WIDENED, so its
 * queued unattended jobs wait (claimJob, unattendedHeldSql). It stays UNATTENDED only when a platform admin sends a new
 * acceptance_ref (naming the passed acceptance evidence for the wider limits) in the same request: that re-activates
 * it (the ramp starts again at day 1) and is audited PILOT_UNATTENDED_ON. Narrowing keeps the mode, for any admin.
 * An acceptance_ref is refused on a SUPERVISED policy (409 PILOT_NOT_UNATTENDED: turn it on instead) and when it is
 * the one already recorded (409 ACCEPTANCE_REF_NOT_NEW).
 */
export async function setPilotPolicy(cloud: Cloud, staff: StaffPrincipal, accountId: string, input: unknown, now: Date = new Date()): Promise<PolicyView> {
  const { acceptance_ref: rawRef, ...limits } = parseOr400(PolicyChangeSchema, input);
  const acceptanceRef = rawRef === undefined ? null : noteText(rawRef, 'ACCEPTANCE_REF_REQUIRED');
  if (acceptanceRef !== null && staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  if (limits.active_hours !== undefined && limits.active_windows !== undefined) {
    throw new HttpError(400, 'BAD_ACTIVE_HOURS', 'send active_hours or active_windows, not both');
  }
  const windowTexts = limits.active_windows ?? limits.active_hours?.split(',').map((w) => w.trim());
  // One window lives in active_from/to_minute as before D48 (active_windows empty); several live in active_windows,
  // with the two columns holding their covering span.
  const windows = windowTexts === undefined ? undefined : checkedWindows(windowTexts);
  return cloud.db.tx(async (tx) => {
    const account = await loadPilotAccountForAdmin(tx, cloud, staff, accountId);
    const before = await policyView(tx, cloud, account);
    await ensurePolicyRow(tx, account, staff.userId);
    // Locked like admitUnattendedWork does, so an admission never counts against half-changed limits.
    const rowBefore = (await tx.one('SELECT * FROM pilot_policies WHERE account_id = $1 FOR UPDATE', [account['account_id']]))!;
    const wasUnattended = rowBefore['mode'] === 'UNATTENDED';
    if (acceptanceRef !== null) {
      if (!wasUnattended) throw new HttpError(409, 'PILOT_NOT_UNATTENDED');
      if (acceptanceRef === String(rowBefore['acceptance_ref'] ?? '').trim()) throw new HttpError(409, 'ACCEPTANCE_REF_NOT_NEW');
    }
    await tx.query(
      `UPDATE pilot_policies SET
         allowed_kinds = COALESCE($2::text[], allowed_kinds),
         daily_ramp = COALESCE($3::jsonb, daily_ramp),
         replies_per_hour = COALESCE($4::int, replies_per_hour),
         active_from_minute = COALESCE($5::int, active_from_minute),
         active_to_minute = COALESCE($6::int, active_to_minute),
         updated_by = $7, updated_at = now(),
         active_windows = COALESCE($8::jsonb, active_windows),
         creates_per_hour = CASE WHEN $9::boolean THEN $10::int ELSE creates_per_hour END,
         create_gap_minutes = COALESCE($11::jsonb, create_gap_minutes)
       WHERE account_id = $1`,
      [
        account['account_id'],
        limits.allowed_kinds ? [...new Set(limits.allowed_kinds)] : null,
        limits.daily_ramp ? JSON.stringify(limits.daily_ramp) : null,
        limits.replies_per_hour ?? null,
        windows ? windows[0]!.from : null,
        windows ? windows[windows.length - 1]!.to : null,
        staff.userId,
        windows ? JSON.stringify(windows.length > 1 ? windows : []) : null,
        limits.creates_per_hour !== undefined,
        limits.creates_per_hour ?? null,
        limits.create_gap_minutes ? JSON.stringify(limits.create_gap_minutes) : null,
      ],
    );
    const rowAfter = (await tx.one('SELECT * FROM pilot_policies WHERE account_id = $1', [account['account_id']]))!;
    const widened = limitsWidened(rowBefore, rowAfter);
    if (acceptanceRef !== null) {
      await tx.query('UPDATE pilot_policies SET activated_by = $2, activated_at = $3::timestamptz, acceptance_ref = $4 WHERE account_id = $1', [
        account['account_id'],
        staff.userId,
        now.toISOString(),
        acceptanceRef,
      ]);
    } else if (wasUnattended && widened) {
      await tx.query("UPDATE pilot_policies SET mode = 'SUPERVISED' WHERE account_id = $1", [account['account_id']]);
    }
    const after = await policyView(tx, cloud, account);
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'PILOT_POLICY_SET',
      target: account['account_id'],
      data: { before: limitsOf(before), after: limitsOf(after), mode: after.mode, widened, ...(acceptanceRef !== null ? { acceptance_ref: acceptanceRef } : {}) },
    });
    if (acceptanceRef !== null) {
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'PILOT_UNATTENDED_ON',
        target: account['account_id'],
        data: { acceptance_ref: acceptanceRef, reason: widened ? 'LIMITS_WIDENED' : 'NEW_ACCEPTANCE_REF', global_setting: cloud.config.pilotUnattended, limits: limitsOf(after) },
      });
    } else if (wasUnattended && widened) {
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'PILOT_UNATTENDED_OFF',
        target: account['account_id'],
        data: { reason: 'LIMITS_WIDENED', before: limitsOf(before), after: limitsOf(after) },
      });
    }
    return after;
  });
}

/**
 * Turns UNATTENDED on (platform admins only, with acceptance_ref naming the passed acceptance evidence) or off (any
 * admin of the tenant). Turning it on starts the ramp again at day 1 (activated_at). It works only while the cloud
 * also runs with META_LISTER_PILOT_UNATTENDED=enabled; the row may be set before. Turning it off also holds the
 * account's queued unattended jobs (claimJob, unattendedHeldSql).
 */
export async function setPilotUnattended(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
  input: { on: true; acceptanceRef: unknown } | { on: false; reason: unknown },
  now: Date = new Date(),
): Promise<PolicyView> {
  const text = noteText(input.on ? input.acceptanceRef : input.reason, input.on ? 'ACCEPTANCE_REF_REQUIRED' : 'REASON_REQUIRED');
  if (input.on && staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  return cloud.db.tx(async (tx) => {
    const account = await loadPilotAccountForAdmin(tx, cloud, staff, accountId);
    await ensurePolicyRow(tx, account, staff.userId);
    if (input.on) {
      await tx.query(
        `UPDATE pilot_policies SET mode = 'UNATTENDED', activated_by = $2, activated_at = $3::timestamptz, acceptance_ref = $4, updated_by = $2, updated_at = now()
         WHERE account_id = $1`,
        [account['account_id'], staff.userId, now.toISOString(), text],
      );
    } else {
      await tx.query("UPDATE pilot_policies SET mode = 'SUPERVISED', updated_by = $2, updated_at = now() WHERE account_id = $1", [account['account_id'], staff.userId]);
    }
    const view = await policyView(tx, cloud, account);
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: input.on ? 'PILOT_UNATTENDED_ON' : 'PILOT_UNATTENDED_OFF',
      target: account['account_id'],
      data: input.on
        ? { acceptance_ref: text, global_setting: cloud.config.pilotUnattended, limits: limitsOf(view) }
        : { reason: text },
    });
    return view;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Start warm-up (task dsh-dealership-setup-page, owner decision D47): one press on the dealership setup page.

/**
 * D49: the minimum gap in minutes between any two warm-up Phase 1 actions of one account (SAVE_LISTING and JOIN_GROUP
 * share it). Not configurable per policy; the posting windows and the day's ramp limits apply as well.
 */
export const PHASE1_GAP_MINUTES = 30;

/** A box counts as online when its last heartbeat is at most this old (the dashboard's devices page uses the same). */
export const BOX_ONLINE_SECONDS = 60;

/*
 * The D48 warm-up defaults from the owner's Best Practices sheet, used only where the Posting page has not saved a
 * value. Phase 1 (days 1-2): nothing is posted; D49 adds 2 saved listings and 3 group joins a day (SAVE_LISTING,
 * JOIN_GROUP, at least PHASE1_GAP_MINUTES apart, inside the posting windows); later days save and join nothing. D90
 * narrows D49: the default joins no group (JOIN_GROUP 0 on every day) until the box's join reader matches live group
 * pages (#376); JOIN_GROUP stays an allowed kind, so a day limit saved on the Posting page still joins. Phase 2 (days
 * 3-7): 1 a day, at least 1440 minutes apart. Phase 3 (days 8-14): 2 a day, at least 120 minutes apart. Phase 4 (day 15 on): 3 a day rising by 1 a day to 15
 * (day 27, which holds), no gap. At most 5 new listings in any hour, only inside 07:00-10:00, 12:00-13:00 and
 * 17:00-19:00 dealership time, no unattended replies. The skip variant leaves out Phase 1.
 * These are configuration, not a proven safe rate: nothing here shows how Facebook treats any rate of actions.
 */
/** D90 keeps JOIN_GROUP here (the owner left removing it open); the default ramp gives it 0 a day. */
export const WARM_UP_DEFAULT_KINDS: readonly PolicyKind[] = ['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP'];
/** The skip-Phase-1 variant allows new listings only: no saves, no joins. */
export const WARM_UP_SKIP_KINDS: readonly PolicyKind[] = ['CREATE_LISTING'];
/** Phase 1 group joins a day as D49 set them; D90 makes the default 0 (PHASE1_DEFAULT_JOINS). */
const D49_PHASE1_JOINS = 3;
const PHASE1_DEFAULT_JOINS = 0;
const D48_PHASES = [
  { phase: 1, days: 2, creates: (_day: number) => 0, saves: 2, joins: PHASE1_DEFAULT_JOINS, gap: 0 },
  { phase: 2, days: 5, creates: (_day: number) => 1, saves: 0, joins: 0, gap: 1440 },
  { phase: 3, days: 7, creates: (_day: number) => 2, saves: 0, joins: 0, gap: 120 },
  { phase: 4, days: 13, creates: (day: number) => 3 + day - 1, saves: 0, joins: 0, gap: 0 },
] as const;
export const WARM_UP_DEFAULT_RAMP: readonly Partial<Record<PolicyKind, number>>[] = D48_PHASES.flatMap((p) =>
  Array.from({ length: p.days }, (_, i) => ({ CREATE_LISTING: p.creates(i + 1), SAVE_LISTING: p.saves, JOIN_GROUP: p.joins })),
);
/** The D49 ramp as saved before D90 (3 joins a day in Phase 1): warmUpPhase still names its phases. */
const D49_DEFAULT_RAMP: readonly Partial<Record<PolicyKind, number>>[] = WARM_UP_DEFAULT_RAMP.map((d, i) =>
  i < D48_PHASES[0].days ? { ...d, JOIN_GROUP: D49_PHASE1_JOINS } : d,
);
/** The D48 ramp as saved before D49 (new listings only): warmUpPhase still names its phases. */
const LEGACY_DEFAULT_RAMP: readonly Partial<Record<PolicyKind, number>>[] = D48_PHASES.flatMap((p) =>
  Array.from({ length: p.days }, (_, i) => ({ CREATE_LISTING: p.creates(i + 1) })),
);
export const WARM_UP_DEFAULT_GAPS: readonly number[] = D48_PHASES.flatMap((p) => Array.from({ length: p.days }, () => p.gap));
export const WARM_UP_SKIP_RAMP: readonly Partial<Record<PolicyKind, number>>[] = WARM_UP_DEFAULT_RAMP.slice(D48_PHASES[0].days);
export const WARM_UP_SKIP_GAPS: readonly number[] = WARM_UP_DEFAULT_GAPS.slice(D48_PHASES[0].days);
export const WARM_UP_DEFAULT_CREATES_PER_HOUR = 5;
export const WARM_UP_DEFAULT_WINDOWS: readonly string[] = ['07:00-10:00', '12:00-13:00', '17:00-19:00'];

export type WarmUpPhase =
  | { phase: 1 | 2 | 3 | 4; day_in_phase: number; phase_days: number | null; ramp_day: number; ramp_days: number }
  | { phase: null; ramp_day: number; ramp_days: number };

/** A ramp day with its kinds in one order: JSONB stores object keys in its own order (shortest first). */
const sortedKeys = (v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v;
const sameList = (a: readonly unknown[], b: readonly unknown[]) => JSON.stringify(a.map(sortedKeys)) === JSON.stringify(b.map(sortedKeys));

/**
 * Where `policy` stands at `now` (D48). ramp_day counts local days in the dealership's zone from the activation (day 1;
 * also day 1 before any activation); ramp_days is the length of the stored ramp. When the ramp and the gaps are exactly
 * the D48 default or its skip variant (with or without the D49 saves and joins, and with the D49 or the D90 joins), it also names the phase, the day in it and the phase's length (null for Phase 4,
 * which goes on); anything else is custom (phase null).
 */
export function warmUpPhase(
  policy: Pick<PolicyView, 'daily_ramp' | 'create_gap_minutes' | 'activated_at' | 'time_zone'>,
  now: Date,
): WarmUpPhase {
  const rampDay = policy.activated_at ? Math.max(1, localTime(now, policy.time_zone).day - localTime(new Date(policy.activated_at), policy.time_zone).day + 1) : 1;
  const rampDays = policy.daily_ramp.length;
  const fullRamp =
    sameList(policy.daily_ramp, WARM_UP_DEFAULT_RAMP) || sameList(policy.daily_ramp, D49_DEFAULT_RAMP) || sameList(policy.daily_ramp, LEGACY_DEFAULT_RAMP);
  const skipRamp = sameList(policy.daily_ramp, WARM_UP_SKIP_RAMP) || sameList(policy.daily_ramp, LEGACY_DEFAULT_RAMP.slice(D48_PHASES[0].days));
  const full = fullRamp && sameList(policy.create_gap_minutes, WARM_UP_DEFAULT_GAPS);
  const skip = skipRamp && sameList(policy.create_gap_minutes, WARM_UP_SKIP_GAPS);
  if (!full && !skip) return { phase: null, ramp_day: rampDay, ramp_days: rampDays };
  let first = 1;
  for (const p of full ? D48_PHASES : D48_PHASES.slice(1)) {
    if (p.phase === 4 || rampDay < first + p.days) {
      return { phase: p.phase, day_in_phase: rampDay - first + 1, phase_days: p.phase === 4 ? null : p.days, ramp_day: rampDay, ramp_days: rampDays };
    }
    first += p.days;
  }
  throw new Error('unreachable: Phase 4 has no end');
}

/** What stops a warm-up start, in the order the setup page lists it. */
export const WARM_UP_BLOCKERS = [
  'NOT_FACEBOOK',
  'ACCOUNT_PAUSED',
  'NOT_SIGNED_IN',
  'IDENTITY_HOLD',
  'BOX_OFFLINE',
  'NO_CITY',
  'STORE_NOT_CONFIRMED',
  'NO_INVENTORY',
  'SERVER_OFF',
] as const;
export type WarmUpBlocker = (typeof WARM_UP_BLOCKERS)[number];

/**
 * Everything missing before `account` may start its warm-up (empty: it may). The setup page shows the list and
 * startWarmUp refuses with it, so they cannot disagree. The account must be a Facebook account that is signed in (READY)
 * without an identity hold, on a box that checked in within BOX_ONLINE_SECONDS, with at least one active city and the
 * Store tick set for its current box (store-ready.ts, #424, D96: the Store licence key is entered and "Choose photos
 * before filling" is off); its dealership needs an ACTIVE inventory source and at least one vehicle in stock; and the
 * cloud must run with both META_LISTER_PILOT_UNATTENDED and the auto-assign setting on. Read only before a start: an
 * account already warming up is never stopped by it.
 */
export async function warmUpBlockers(db: Db, cloud: Cloud, account: Row): Promise<WarmUpBlocker[]> {
  const missing: WarmUpBlocker[] = [];
  if (account['platform'] !== FACEBOOK_PLATFORM) missing.push('NOT_FACEBOOK');
  if (account['status'] === 'DISABLED') missing.push('ACCOUNT_PAUSED');
  else if (account['status_reason'] === 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED') missing.push('IDENTITY_HOLD');
  else if (account['status'] !== 'READY') missing.push('NOT_SIGNED_IN');
  const box = await db.one(
    `SELECT 1 AS online FROM devices WHERE device_id = $1 AND status = 'ACTIVE' AND last_seen_at IS NOT NULL
        AND EXTRACT(EPOCH FROM (now() - last_seen_at)) <= $2`,
    [account['device_id'], BOX_ONLINE_SECONDS],
  );
  if (!box) missing.push('BOX_OFFLINE');
  const city = await db.one('SELECT 1 AS any FROM account_cities WHERE account_id = $1 AND active LIMIT 1', [account['account_id']]);
  if (!city) missing.push('NO_CITY');
  if (!(await storeReadyConfirmed(db, account))) missing.push('STORE_NOT_CONFIRMED');
  const inventory = await db.one(
    `SELECT 1 AS any WHERE EXISTS (SELECT 1 FROM inventory_sources WHERE dealership_id = $1 AND status = 'ACTIVE')
        AND EXISTS (SELECT 1 FROM vehicles WHERE dealership_id = $1 AND status = 'IN_STOCK')`,
    [account['dealership_id']],
  );
  if (!inventory) missing.push('NO_INVENTORY');
  if (!(cloud.config.pilotUnattended && cloud.config.pilotAutoAssign)) missing.push('SERVER_OFF');
  return missing;
}

/**
 * Start warm-up: in one transaction, switches Facebook posting on (setFacebookPosting, audited
 * FACEBOOK_POSTING_ENABLED unless it was on already), fills in the D48 defaults only where the Posting page saved
 * nothing (no kinds: new listings only; no ramp: the D48 ramp and its gaps, or with `skipPhase1` the same without the
 * two Phase 1 days, keeping any gaps already saved; no hourly cap on creates: 5; no windows and the single window still
 * the 09:00-18:00 default: 07:00-10:00, 12:00-13:00 and 17:00-19:00; replies per hour keep their stored value, 0 by
 * default), audited PILOT_POLICY_SET when anything was filled in, and turns the policy UNATTENDED with acceptance_ref
 * "D47 warm-up start by <email> at <ISO time>" (the ramp starts at day 1), audited PILOT_UNATTENDED_ON and
 * WARM_UP_STARTED (with skip_phase_1).
 * Refusals, in order: 404 across tenants; 403 PLATFORM_ADMIN_ONLY; 409 NOT_A_FACEBOOK_ACCOUNT; 409
 * WARM_UP_ALREADY_STARTED while posting is on and the policy is UNATTENDED (no restart: "Back to supervised" first);
 * 409 WARM_UP_NOT_READY with the missing items (warmUpBlockers). D47 is the owner's decision to start warm-ups from the
 * dashboard; it does not open the external gates O01/O02.
 */
export async function startWarmUp(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
  options: { skipPhase1?: boolean } = {},
  now: Date = new Date(),
): Promise<PolicyView> {
  const skipPhase1 = options.skipPhase1 === true;
  return cloud.db.tx(async (tx) => {
    const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR KEY SHARE', [accountId]);
    if (!account) throw notFound('NO_SUCH_ACCOUNT');
    assertTenantAccess(staff, account['tenant_id']);
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    if (account['platform'] !== FACEBOOK_PLATFORM) throw new HttpError(409, 'NOT_A_FACEBOOK_ACCOUNT');
    const current = await tx.one('SELECT mode FROM pilot_policies WHERE account_id = $1', [accountId]);
    if (current?.['mode'] === 'UNATTENDED' && (await facebookPostingOn(tx, accountId))) throw new HttpError(409, 'WARM_UP_ALREADY_STARTED');
    const missing = await warmUpBlockers(tx, cloud, account);
    if (missing.length > 0) throw new HttpError(409, 'WARM_UP_NOT_READY', `missing: ${missing.join(', ')}`);
    const staffRow = await tx.one('SELECT email FROM staff_users WHERE user_id = $1', [staff.userId]);
    const acceptanceRef = `D47 warm-up start by ${String(staffRow?.['email'] ?? staff.userId)} at ${now.toISOString()}`;

    await setFacebookPosting({ ...cloud, db: tx }, staff, accountId, true);
    const before = await policyView(tx, cloud, account);
    await ensurePolicyRow(tx, account, staff.userId);
    const row = (await tx.one('SELECT * FROM pilot_policies WHERE account_id = $1 FOR UPDATE', [accountId]))!;
    const fillKinds = (row['allowed_kinds'] as string[]).length === 0;
    const fillRamp = (row['daily_ramp'] as unknown[]).length === 0;
    const fillGaps = fillRamp && gapsOf(row).length === 0;
    const fillCap = capOf(row) === null;
    const fillWindows =
      (row['active_windows'] as unknown[]).length === 0 && Number(row['active_from_minute']) === DEFAULT_FROM && Number(row['active_to_minute']) === DEFAULT_TO;
    const windows = checkedWindows(WARM_UP_DEFAULT_WINDOWS);
    await tx.query(
      `UPDATE pilot_policies SET
         allowed_kinds = COALESCE($2::text[], allowed_kinds),
         daily_ramp = COALESCE($3::jsonb, daily_ramp),
         mode = 'UNATTENDED', activated_by = $4, activated_at = $5::timestamptz, acceptance_ref = $6, updated_by = $4, updated_at = now(),
         create_gap_minutes = COALESCE($7::jsonb, create_gap_minutes),
         creates_per_hour = COALESCE(creates_per_hour, $8::int),
         active_windows = COALESCE($9::jsonb, active_windows),
         active_from_minute = COALESCE($10::int, active_from_minute),
         active_to_minute = COALESCE($11::int, active_to_minute)
       WHERE account_id = $1`,
      [
        accountId,
        fillKinds ? [...(skipPhase1 ? WARM_UP_SKIP_KINDS : WARM_UP_DEFAULT_KINDS)] : null,
        fillRamp ? JSON.stringify(skipPhase1 ? WARM_UP_SKIP_RAMP : WARM_UP_DEFAULT_RAMP) : null,
        staff.userId,
        now.toISOString(),
        acceptanceRef,
        fillGaps ? JSON.stringify(skipPhase1 ? WARM_UP_SKIP_GAPS : WARM_UP_DEFAULT_GAPS) : null,
        fillCap ? WARM_UP_DEFAULT_CREATES_PER_HOUR : null,
        fillWindows ? JSON.stringify(windows) : null,
        fillWindows ? windows[0]!.from : null,
        fillWindows ? windows[windows.length - 1]!.to : null,
      ],
    );
    const after = await policyView(tx, cloud, account);
    const base = { tenantId: account['tenant_id'] as string, actorType: 'staff' as const, actorId: staff.userId, target: accountId };
    const defaultsApplied = fillKinds || fillRamp || fillGaps || fillCap || fillWindows;
    if (defaultsApplied) {
      await audit(tx, {
        ...base,
        action: 'PILOT_POLICY_SET',
        data: { before: limitsOf(before), after: limitsOf(after), mode: after.mode, widened: true, acceptance_ref: acceptanceRef },
      });
    }
    await audit(tx, {
      ...base,
      action: 'PILOT_UNATTENDED_ON',
      data: { acceptance_ref: acceptanceRef, reason: 'WARM_UP_START', global_setting: cloud.config.pilotUnattended, limits: limitsOf(after) },
    });
    await audit(tx, {
      ...base,
      action: 'WARM_UP_STARTED',
      data: { account_id: accountId, dealership_id: account['dealership_id'], acceptance_ref: acceptanceRef, limits: limitsOf(after), defaults_applied: defaultsApplied, skip_phase_1: skipPhase1 },
    });
    return after;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The unattended admission, in the transaction that created the job.

/**
 * #454: the one test of "this job never reached Publish", from the job's own records only. SQL condition on a jobs row
 * `j`. Every reader asks this one: the planner's release of a stranded PENDING_CREATE listing and its two-per-version
 * brake (listing-planner/planner.ts), and the limits below (JOB_NOT_SENT_SQL). True only when all of these hold:
 * - FAILED by a not-sent report of the box or by the lease reaper of a CLAIMED job (LEASE_EXPIRED_BEFORE_SEND): any
 *   failure_reason but NOT_PRESENT_AFTER_RECONCILE, which is a verdict of looks after a send that may have happened;
 * - the box did not say it stopped after MAYBE_SENT (result.after_maybe_sent, kept since cloud 03b30fc, 2026-12-03);
 * - no event the box sends only at or after MAYBE_SENT arrived, in any attempt (MAYBE_SENT, ACTION_CONFIRMED,
 *   ACTION_NOT_CONFIRMED: best effort, so their absence alone proves nothing, but one of them disproves);
 * - not a PRECONDITION_FAILED with no result whose last attempt had begin-send (audited JOB_BEGIN_SEND). The box
 *   reports PRECONDITION_FAILED after begin-send only after MAYBE_SENT (src/worker/executor.ts sideEffect), and a cloud
 *   before 03b30fc dropped its flag. Read only for those rows, so the audit table (no index on target) is seldom scanned.
 * UNKNOWN, VERIFIED, CANCELLED and in-flight jobs are never true. Anything else is "may have reached Publish".
 */
export const JOB_NEVER_REACHED_PUBLISH_SQL = `(j.state = 'FAILED' AND j.failure_reason IS NOT NULL AND j.failure_reason <> 'NOT_PRESENT_AFTER_RECONCILE'
  AND COALESCE(j.result->>'after_maybe_sent', '') <> 'true'
  AND NOT EXISTS (SELECT 1 FROM job_events e WHERE e.job_id = j.job_id AND e.event_type IN ('MAYBE_SENT', 'ACTION_CONFIRMED', 'ACTION_NOT_CONFIRMED'))
  AND NOT (j.failure_reason = 'PRECONDITION_FAILED' AND j.result IS NULL
           AND EXISTS (SELECT 1 FROM audit_events a WHERE a.action = 'JOB_BEGIN_SEND' AND a.target = j.job_id AND a.data->>'attempt_no' = j.attempt_no::text)))`;
/**
 * Owner decision 2026-12-03 ("todays post didnt count because there wasnt a post"): a new listing the box stopped
 * before anything was sent does not use up the account's daily number, hourly cap or spacing. SQL condition on a jobs
 * row `j`: it ended FAILED having provably sent nothing, the same test as the planner's release (#454). A job that may
 * have reached the platform (found absent only by a reconcile, stopped after MAYBE_SENT, or without proof) still counts.
 */
export const JOB_NOT_SENT_SQL = JOB_NEVER_REACHED_PUBLISH_SQL;
/** SQL condition on a pilot_usage row `pu`: true for a new listing that was never sent (see JOB_NOT_SENT_SQL). */
export const USAGE_NOT_SENT_SQL = `(pu.kind = 'CREATE_LISTING' AND EXISTS (SELECT 1 FROM jobs j WHERE j.job_id = pu.job_id AND ${JOB_NOT_SENT_SQL}))`;
/** Not-sent creates do not count, but they are braked: at most this many a local day, then the account waits for a person or tomorrow. */
export const NOT_SENT_CREATES_PER_DAY = 3;
/** ...and this long between a stopped create and the next try, so a repeating fault cannot open the platform every minute. */
export const NOT_SENT_RETRY_GAP_MINUTES = 10;
/**
 * Owner 2026-12-09 ("we are posting for salesperson-c again, bypassing the 3 failed rule"): the audit action of a Dreidas
 * admin letting a braked account try new listings again today (allowStoppedCreatesAgain). The brake counts only the
 * stops after the day's last clear, so three more stops brake it again; the retry gap and every other limit stay.
 */
export const NOT_SENT_BRAKE_CLEARED = 'PILOT_NOT_SENT_BRAKE_CLEARED';
/**
 * #374, owner 2026-12-09 ("we need founder-b posting too"): SQL condition on a jobs row `j`: a create the box stopped after
 * MAYBE_SENT but before Publish (FAILED with after_maybe_sent; the box sets it only for a definite failure strictly
 * before the external effect). It counts like a post (2026-12-03) until a Dreidas admin's clear (NOT_SENT_BRAKE_CLEARED);
 * from the clear on, those before it count as never sent. Never an UNKNOWN create, never one found absent by a reconcile.
 */
export const JOB_STOPPED_BEFORE_PUBLISH_SQL = `j.state = 'FAILED' AND COALESCE(j.failure_reason, '') <> 'NOT_PRESENT_AFTER_RECONCILE' AND COALESCE(j.result->>'after_maybe_sent', '') = 'true'`;
/** SQL condition on a pilot_usage row `pu`: a new listing stopped before Publish (see JOB_STOPPED_BEFORE_PUBLISH_SQL). */
export const USAGE_STOPPED_BEFORE_PUBLISH_SQL = `(pu.kind = 'CREATE_LISTING' AND EXISTS (SELECT 1 FROM jobs j WHERE j.job_id = pu.job_id AND ${JOB_STOPPED_BEFORE_PUBLISH_SQL}))`;
/**
 * SQL condition on a pilot_usage row `pu`: it counts toward the limits. `clearParam` is the placeholder of the account's
 * last clear (lastBrakeClearSql: '-infinity' when there is none).
 */
export const usageCountedSql = (clearParam: string): string =>
  `(NOT ${USAGE_NOT_SENT_SQL} AND NOT (${USAGE_STOPPED_BEFORE_PUBLISH_SQL} AND pu.used_at <= ${clearParam}::timestamptz))`;

/** The account's last clear at or before `now`, or null. */
export async function lastBrakeClear(db: Db, accountId: string, now: Date): Promise<Date | null> {
  const clear = await db.one(
    `SELECT max((data->>'cleared_at')::timestamptz) AS at FROM audit_events
     WHERE action = $1 AND target = $2 AND (data->>'cleared_at')::timestamptz <= $3::timestamptz`,
    [NOT_SENT_BRAKE_CLEARED, accountId, now.toISOString()],
  );
  return clear?.['at'] ? new Date(clear['at']) : null;
}
/** The value for usageCountedSql's placeholder. */
export const lastBrakeClearSql = (clear: Date | null): string => (clear ? clear.toISOString() : '-infinity');

/** How many of these stops (times of not-sent creates) came after the last clear of the brake at or before `now`. */
async function stopsAfterLastClear(db: Db, accountId: string, stops: readonly Date[], now: Date): Promise<number> {
  // Below the brake a clear changes nothing: skip the read (every planner pass asks).
  if (stops.length < NOT_SENT_CREATES_PER_DAY) return stops.length;
  const after = (await lastBrakeClear(db, accountId, now))?.getTime() ?? Number.NEGATIVE_INFINITY;
  return stops.filter((s) => s.getTime() > after).length;
}

/**
 * The new listings the box stopped on this account this local day: before sending (today, those since the last clear,
 * whether the brake holds) and, #374, before Publish after it began (beforePublish, since the last clear: they count
 * toward the day until a clear).
 */
export async function stoppedCreatesToday(
  db: Db,
  accountId: string,
  tz: string,
  now: Date,
): Promise<{ today: number; sinceClear: number; braked: boolean; beforePublish: number }> {
  const rows = await db.query(
    `SELECT pu.used_at, ${USAGE_NOT_SENT_SQL} AS not_sent FROM pilot_usage pu
     WHERE pu.account_id = $1 AND pu.used_at > $2::timestamptz AND (${USAGE_NOT_SENT_SQL} OR ${USAGE_STOPPED_BEFORE_PUBLISH_SQL})`,
    // #452 E1: no upper bound, as in the admission (a stop stamped after this caller's clock is today's too).
    [accountId, new Date(now.getTime() - 49 * 3_600_000).toISOString()],
  );
  const day = localTime(now, tz).day;
  const ofToday = rows.filter((r) => localTime(new Date(r['used_at']), tz).day === day);
  const today = ofToday.filter((r) => r['not_sent'] === true).map((r) => new Date(r['used_at']));
  const sinceClear = await stopsAfterLastClear(db, accountId, today, now);
  const clear = (await lastBrakeClear(db, accountId, now))?.getTime() ?? Number.NEGATIVE_INFINITY;
  const beforePublish = ofToday.filter((r) => r['not_sent'] !== true && new Date(r['used_at']).getTime() > clear).length;
  return { today: today.length, sinceClear, braked: sinceClear >= NOT_SENT_CREATES_PER_DAY, beforePublish };
}

/**
 * A Dreidas admin lets an account whose new listings the box stopped NOT_SENT_CREATES_PER_DAY times today try again
 * today (owner 2026-12-09), and (#374) gives back today's creates stopped before Publish. Refused for anyone but a
 * platform_admin (403), a non-pilot account (409) and an account with neither (409 NOT_BRAKED). Audited with the
 * day's counts; the clear itself is that audit entry.
 */
export async function allowStoppedCreatesAgain(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
  now: Date = new Date(),
): Promise<{ account_id: string; stopped_today: number; stopped_before_publish: number; cleared_at: string }> {
  return cloud.db.tx(async (tx) => {
    const account = await loadPilotAccountForAdmin(tx, cloud, staff, accountId);
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    // Locked like admitUnattendedWork, so an admission never counts against a half-made clear.
    await tx.query('SELECT 1 FROM pilot_policies WHERE account_id = $1 FOR UPDATE', [accountId]);
    const tz = String((await tx.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [account['dealership_id']]))!['timezone']);
    const brake = await stoppedCreatesToday(tx, accountId, tz, now);
    if (!brake.braked && brake.beforePublish === 0) throw new HttpError(409, 'NOT_BRAKED');
    const clearedAt = now.toISOString();
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: NOT_SENT_BRAKE_CLEARED,
      target: accountId,
      data: { account_id: accountId, dealership_id: account['dealership_id'], stopped_today: brake.today, stopped_before_publish: brake.beforePublish, cleared_at: clearedAt },
    });
    return { account_id: accountId, stopped_today: brake.today, stopped_before_publish: brake.beforePublish, cleared_at: clearedAt };
  });
}

/**
 * Lets a job the system principal created on a pilot account through without an owner approval, or refuses it (409,
 * which rolls the whole request back). The policy row is locked FOR UPDATE, so two admissions for one account take
 * turns and the limits hold. Every admitted job gets a pilot_usage row (counted by the limits) and an audit entry.
 */
export async function admitUnattendedWork(tx: Db, account: Row, result: { operation: Row; job: Row }, now: Date): Promise<void> {
  const kind = String(result.job['kind']) as PolicyKind;
  const { rampDay, limit, usedToday } = await unattendedChecks(tx, account, kind, now, result.operation);
  await tx.query(
    `INSERT INTO pilot_usage (usage_id, tenant_id, dealership_id, account_id, kind, job_id, used_at) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
    [newId('pus'), account['tenant_id'], account['dealership_id'], account['account_id'], kind, result.job['job_id'], now.toISOString()],
  );
  await audit(tx, {
    tenantId: account['tenant_id'],
    actorType: 'system',
    actorId: 'pilot-policy',
    action: 'PILOT_UNATTENDED_USED',
    target: result.job['job_id'],
    data: { account_id: account['account_id'], kind, payload_sha256: result.operation['payload_hash'], ramp_day: rampDay, used_today: usedToday + 1, daily_limit: limit },
  });
}

/**
 * fix-cloud-freeze-planner-bloat: the refusal admitUnattendedWork would give a job of `kind` on this account now, read
 * only (no lock, no insert), or null when it would let one through. The account-level checks only: the listing
 * assignment of a create is not looked at. The planners ask this before they build a job behind a savepoint, so an
 * account at its limit costs one read per pass instead of an inserted and rolled-back listing, operation and job per
 * vehicle (dead rows PGlite never vacuums). The admission in the job's transaction stays the authority.
 */
export async function unattendedRefusal(tx: Db, account: Row, kind: PolicyKind, now: Date): Promise<string | null> {
  try {
    await unattendedChecks(tx, account, kind, now, null);
    return null;
  } catch (err) {
    if (err instanceof HttpError && err.status === 409) return err.code;
    throw err;
  }
}

/**
 * The checks of the unattended admission, in order; throws the 409 refusal. With an operation (the admission itself)
 * the policy row is locked FOR UPDATE and a create's listing assignment is checked; without one (unattendedRefusal)
 * it only reads.
 */
async function unattendedChecks(
  tx: Db,
  account: Row,
  kind: PolicyKind,
  now: Date,
  operation: Row | null,
): Promise<{ rampDay: number; limit: number; usedToday: number }> {
  if ((await activePause(tx, account['tenant_id'], account['dealership_id'])) !== null) throw new HttpError(409, 'WORK_PAUSED');
  const policy = await tx.one(`SELECT * FROM pilot_policies WHERE account_id = $1${operation ? ' FOR UPDATE' : ''}`, [account['account_id']]);
  if (!policy || policy['mode'] !== 'UNATTENDED' || !String(policy['acceptance_ref'] ?? '').trim()) throw new HttpError(409, 'PILOT_NOT_UNATTENDED');
  if (!(policy['allowed_kinds'] as string[]).includes(kind)) throw new HttpError(409, 'PILOT_KIND_NOT_ALLOWED');
  const tz = String((await tx.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [account['dealership_id']]))!['timezone']);
  const local = localTime(now, tz);
  // D61: the windows are for posting; a reply to a buyer may go at any hour (its hourly number still applies).
  if (kind !== 'SEND_REPLY' && !insideWindows(policyWindows(policy), local.minute)) throw new HttpError(409, 'PILOT_OUTSIDE_ACTIVE_HOURS');
  if (kind === 'CREATE_LISTING' && operation) await assertListingAssigned(tx, account, operation);

  const ramp = policy['daily_ramp'] as Partial<Record<PolicyKind, number>>[];
  const rampDay = Math.max(1, local.day - localTime(new Date(policy['activated_at']), tz).day + 1);
  const limit = rampLimit(ramp, rampDay, kind);
  // Usage of the last 49 hours, sorted into local days here (no time zone arithmetic in SQL). #452 E1: no upper bound.
  // used_at is the admitting caller's clock, and a planner pass keeps the clock it started with while a staff Plan now
  // or approval admits work stamped later: a row after this caller's `now` is real usage and counts in every limit.
  const all = await tx.query(
    `SELECT pu.used_at, ${USAGE_NOT_SENT_SQL} AS not_sent, ${USAGE_STOPPED_BEFORE_PUBLISH_SQL} AS before_publish FROM pilot_usage pu
     WHERE pu.account_id = $1 AND pu.kind = $2 AND pu.used_at > $3::timestamptz`,
    [account['account_id'], kind, new Date(now.getTime() - 49 * 3_600_000).toISOString()],
  );
  // #374: a create stopped before Publish counts until a Dreidas admin's clear; the ones before it are as never sent.
  const clear = all.some((r) => r['before_publish'] === true) ? await lastBrakeClear(tx, account['account_id'], now) : null;
  const given = (r: Row) => clear !== null && r['before_publish'] === true && new Date(r['used_at']).getTime() <= clear.getTime();
  // A create that was never sent is not a post: it counts toward none of the limits below, only toward its own brake.
  const recent = all.filter((r) => r['not_sent'] !== true && !given(r));
  const notSent = all.filter((r) => r['not_sent'] === true || given(r));
  const usedToday = recent.filter((r) => localTime(new Date(r['used_at']), tz).day === local.day).length;
  if (usedToday >= limit) throw new HttpError(409, 'PILOT_DAILY_LIMIT');
  if (kind === 'CREATE_LISTING') {
    const stoppedToday = notSent.map((r) => new Date(r['used_at'])).filter((at) => localTime(at, tz).day === local.day);
    if ((await stopsAfterLastClear(tx, account['account_id'], stoppedToday, now)) >= NOT_SENT_CREATES_PER_DAY) throw new HttpError(409, 'PILOT_NOT_SENT_LIMIT');
    if (notSent.some((r) => new Date(r['used_at']).getTime() > now.getTime() - NOT_SENT_RETRY_GAP_MINUTES * 60_000)) throw new HttpError(409, 'PILOT_MIN_GAP');
    // D48: the hourly cap on new listings, then the minimum gap of this ramp day since the last admitted create.
    const cap = capOf(policy);
    const lastHour = recent.filter((r) => new Date(r['used_at']).getTime() > now.getTime() - 3_600_000).length;
    if (cap !== null && lastHour >= cap) throw new HttpError(409, 'PILOT_HOURLY_LIMIT');
    const gap = createGapMinutes(gapsOf(policy), rampDay);
    if (gap > 0) {
      // #452 E1: the latest counted create, also one stamped after this caller's clock (then the gap is not over).
      const last = await tx.one(`SELECT max(pu.used_at) AS at FROM pilot_usage pu WHERE pu.account_id = $1 AND pu.kind = 'CREATE_LISTING' AND ${usageCountedSql('$2')}`, [
        account['account_id'],
        lastBrakeClearSql(clear),
      ]);
      if (last?.['at'] && now.getTime() - new Date(last['at']).getTime() < gap * 60_000) throw new HttpError(409, 'PILOT_MIN_GAP');
    }
  }
  if (kind === 'SAVE_LISTING' || kind === 'JOIN_GROUP') {
    // D49: one shared gap between any two Phase 1 actions (a save and a join count alike). Creates are not counted
    // here, and the hourly cap and the create gap above count creates only.
    // #452 E1: also a save or join stamped after this caller's clock.
    const last = await tx.one("SELECT max(used_at) AS at FROM pilot_usage WHERE account_id = $1 AND kind IN ('SAVE_LISTING', 'JOIN_GROUP')", [account['account_id']]);
    if (last?.['at'] && now.getTime() - new Date(last['at']).getTime() < PHASE1_GAP_MINUTES * 60_000) throw new HttpError(409, 'PILOT_MIN_GAP');
  }
  if (kind === 'SEND_REPLY') {
    // #458 (owner, 2026-12-12): an automatic reply only in AUTO. REVIEW sends only replies a person approved (a staff
    // pilot approval, not this admission), and OFF blocks every automatic reply. The admission reads the mode under a
    // share lock, so a mode change (setReplyMode locks the row) either waits for this job and cancels it, or is seen here.
    const mode = await tx.one(`SELECT reply_mode FROM accounts WHERE account_id = $1${operation ? ' FOR SHARE' : ''}`, [account['account_id']]);
    if (mode?.['reply_mode'] !== 'AUTO') throw new HttpError(409, 'PILOT_KIND_NOT_ALLOWED');
    const lastHour = recent.filter((r) => new Date(r['used_at']).getTime() > now.getTime() - 3_600_000).length;
    if (lastHour >= Number(policy['replies_per_hour'])) throw new HttpError(409, 'PILOT_HOURLY_LIMIT');
  }
  return { rampDay, limit, usedToday };
}

/**
 * SQL condition for claimJob over jobs aliased `alias`: true when the job was let through by the unattended policy
 * (a pilot_usage row) and that policy is no longer in force, because the cloud now runs without
 * META_LISTER_PILOT_UNATTENDED=enabled (`unattendedParam` is false) or the account's policy is no longer UNATTENDED.
 * Such a job waits, QUEUED and untouched, until both are on again or staff cancel it. #458: an unattended SEND_REPLY
 * also waits while its account is not in AUTO (owner, 2026-12-12: automatic replies only in AUTO).
 *
 * #458 review: a SEND_REPLY with no person's approval of its own (no pilot approval bound to it; every approved Facebook
 * reply, from the Replies page or by hand, consumes one in the transaction that makes the job) is held by the same rule
 * when any job of its operation was let through unattended. That is the fresh job jobs.ts resolveReconciliation queues
 * when a check finds an UNKNOWN automatic reply definitely absent: it has no pilot_usage row of its own. Looked up
 * through pilot_usage_account (account, kind) and the jobs primary key, so claimJob scans no jobs by operation.
 *
 * #473: a fresh job whose operation a person approved after its last unattended job (replyApprovalCarriesOverSql) is
 * that person's reply, not an automatic one: it is not held.
 */
export const unattendedHeldSql = (alias: string, unattendedParam: string): string => {
  const notInForce = `(NOT ${unattendedParam}::boolean OR pp.mode IS DISTINCT FROM 'UNATTENDED'
       OR (${alias}.kind = 'SEND_REPLY' AND EXISTS (SELECT 1 FROM accounts ra WHERE ra.account_id = pu.account_id AND ra.reply_mode IS DISTINCT FROM 'AUTO')))`;
  return `(EXISTS (SELECT 1 FROM pilot_usage pu LEFT JOIN pilot_policies pp ON pp.account_id = pu.account_id
     WHERE pu.job_id = ${alias}.job_id AND ${notInForce})
   OR (${alias}.kind = 'SEND_REPLY' AND NOT EXISTS (SELECT 1 FROM pilot_approvals pa WHERE pa.used_job_id = ${alias}.job_id)
     AND EXISTS (SELECT 1 FROM pilot_usage pu JOIN jobs oj ON oj.job_id = pu.job_id LEFT JOIN pilot_policies pp ON pp.account_id = pu.account_id
       WHERE pu.account_id = ${alias}.account_id AND pu.kind = 'SEND_REPLY' AND oj.operation_id = ${alias}.operation_id AND ${notInForce})
     AND NOT ${replyApprovalCarriesOverSql(alias)}))`;
};

/**
 * #473 (review of #458): SQL that is true when the SEND_REPLY job `alias` carries a person's approval it did not consume
 * itself. That is the fresh job jobs.ts resolveReconciliation queues when a check finds an approved reply definitely
 * not in the chat: it copies the operation's payload, which the approved job carried, but no approval row points at it.
 *
 * It carries the approval when another job of its operation, with the same payload hash, consumed a pilot approval or
 * is the job of a sent reply draft, and no job of the operation was let through unattended (pilot_usage) after that
 * approved job. A later unattended job means the operation went back to being automatic, and its fresh try stays
 * held. Looked up from pilot_approvals (used_job_id is UNIQUE) and reply_drafts, never by scanning jobs by operation.
 */
export const replyApprovalCarriesOverSql = (alias: string): string => {
  const noLaterUnattended = (approved: string) => `NOT EXISTS (SELECT 1 FROM pilot_usage cpu JOIN jobs cuj ON cuj.job_id = cpu.job_id
         WHERE cpu.account_id = ${alias}.account_id AND cpu.kind = 'SEND_REPLY' AND cuj.operation_id = ${alias}.operation_id
           AND cuj.created_at > ${approved}.created_at)`;
  return `(EXISTS (SELECT 1 FROM pilot_approvals cpa JOIN jobs caj ON caj.job_id = cpa.used_job_id
       WHERE cpa.account_id = ${alias}.account_id AND cpa.kind = 'SEND_REPLY' AND caj.operation_id = ${alias}.operation_id
         AND caj.job_id <> ${alias}.job_id AND caj.payload_hash = ${alias}.payload_hash AND ${noLaterUnattended('caj')})
     OR EXISTS (SELECT 1 FROM reply_drafts crd JOIN jobs cdj ON cdj.job_id = crd.job_id
       WHERE crd.account_id = ${alias}.account_id AND crd.state = 'SENT' AND cdj.operation_id = ${alias}.operation_id
         AND cdj.job_id <> ${alias}.job_id AND cdj.payload_hash = ${alias}.payload_hash AND ${noLaterUnattended('cdj')}))`;
};
