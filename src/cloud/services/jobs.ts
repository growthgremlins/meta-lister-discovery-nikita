import { canonicalJson, sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import {
  DESCRIPTION_CHECK_UNATTENDED,
  ENVELOPE_VERSION,
  FINAL_NOT_SENT_REASONS,
  INBOX_LAYOUT_NOT_SENT_REASON,
  inboxLayoutCode,
  isInboxLayoutReadReason,
  isPhase1Kind,
  PHASE1_CAPABILITY,
  PHASE1_KINDS,
  SAVED_LISTING_ID,
  SIDE_EFFECT_KINDS,
  sanitizeInboxLayout,
  type CompletionReport,
  type JobEnvelope,
  type JobEvents,
  type JobKind,
  type JoinGroupState,
  type Lease,
  type JoinGroupPayload,
  type ListingPackage,
  type RetireListingPayload,
  type SaveListingPayload,
} from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import { isUniqueViolation, type Db, type Row } from '../db/db.js';
import { accountTarget, pauseAccount } from './accounts.js';
import { advanceCityRotation, createLocationFor } from './account-locations.js';
import { activePause, pausedScopeSql } from './controls.js';
import { isJoinGroupState, recordGroupJoin } from './facebook-groups.js';
import { facebookPostingOn, facebookPostingOnSql } from './facebook-posting.js';
import { assertPilotAdmin, consumePilotApproval, gateWork, OPEN_PLATFORMS, PILOT_PLATFORM, pilotPreview, staffRequester, type PilotPreview } from './pilot-gate.js';
import {
  assertVehicleAssigned,
  staffPilotRequest,
  systemPilot,
  systemPilotRequest,
  unattendedHeldSql,
  unattendedRefusal,
  type PilotRequest,
  type PolicyKind,
  type SystemPilot,
} from './pilot-policy.js';
import { signLease } from './leases.js';
import { controlHeldSql } from './live-view.js';
import { assertTenantAccess, audit, iso, notFound, retryOnUniqueRace } from './util.js';
import { buildListingPackage, withPolicyPhotos } from './vehicles.js';

/*
 * Job engine. The rules, in plain words:
 *  - A business operation (operation_key) happens at most once. Jobs are only transport tickets for it.
 *  - attempt_no is the fencing token: the cloud refuses begin-send / events / completion from an old attempt.
 *  - A worker may cause an external effect only after the cloud acknowledged begin-send (state SENDING).
 *  - SENDING that goes quiet becomes UNKNOWN and is never handed out again. Only verification resolves it.
 *  - Only attempts that provably sent nothing are retried, and only up to maxNotSentRetries.
 */

export interface OperationInput {
  tenantId: string;
  dealershipId: string;
  accountId: string;
  deviceId: string;
  kind: JobKind;
  operationKey: string;
  targetKey: string;
  payload: unknown;
  priority?: number;
}

export interface OperationResult {
  operation: Row;
  job: Row;
  created: boolean;
}

export interface RequestOptions {
  onPayloadMismatch?: 'error' | 'return_existing';
  /** Who asked, for the audit entry written when a cancelled or failed operation is reopened. Default: the system. */
  actor?: RequestActor;
  /**
   * ops-1e: reopen an operation whose every ticket FAILED, as a CANCELLED one is. An explicit staff request sets it (the
   * listing request cores, for a staff actor). Two automatic callers do, both with a limit: the inbox's reply retry (D89,
   * inbox.ts failedReplyToRetry: the same text, MAX_REPLY_TRIES tickets in all, within REPLY_RETRY_HOURS) and the
   * planner's take-down that the looks showed not done (D94, MAX_RETIRE_TRIES tickets in all). The planner's creates and
   * updates and the scheduled sync never do, so a failed operation is not asked for again on every run.
   */
  reopenFailed?: boolean;
}

/** Who asks for an operation: recorded on the audit entries the request writes. */
export interface RequestActor {
  type: string;
  id: string | null;
  /** What the Facebook pilot rules need about this request (pil-4a, pilot-policy.ts). Absent: the pil-3 rule. */
  pilot?: PilotRequest;
}

const staffActor = (staff: StaffPrincipal): RequestActor => ({ type: 'staff', id: staff.userId });

/*
 * Asking for an operation again returns what exists (dedupe on operation_key), with two exceptions:
 *  - an operation that was CANCELLED before it was ever sent. revokeDevice cancels only PENDING operations whose ticket
 *    is QUEUED, and a QUEUED ticket provably caused nothing (a worker may only act after begin-send, and only not-sent
 *    outcomes go back to the queue);
 *  - ops-1e, for a caller that sets RequestOptions.reopenFailed (staff, and the two above): an operation that FAILED. A
 *    FAILED ticket provably sent nothing (FAILED_NOT_SENT, a lease that expired before begin-send) or was looked for and
 *    found not done (reconciled as absent, D94), so asking again is not a blind retry of an external action.
 * Such an operation is reopened: back to PENDING with the new request's payload and a fresh QUEUED ticket, audited as
 * OPERATION_REREQUESTED. The tickets decide, not only the operation's state: if any ticket of the operation is queued,
 * claimed, sending, UNKNOWN or VERIFIED, or the latest one is not FAILED or CANCELLED, nothing is reopened. An
 * IN_DOUBT or DONE operation is never reopened. For a Facebook pilot request the caller's consumePilotApproval runs in
 * the same transaction, so a request without a fresh approval of the new payload rolls the reopen back.
 */
export async function requestOperation(tx: Db, input: OperationInput, opts: RequestOptions = {}): Promise<OperationResult> {
  const payloadHash = sha256Hex(canonicalJson(input.payload));
  const inserted = await tx.one(
    `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'PENDING')
     ON CONFLICT (tenant_id, operation_key) DO NOTHING RETURNING *`,
    [newId('op'), input.tenantId, input.dealershipId, input.accountId, input.kind, input.operationKey, input.targetKey, JSON.stringify(input.payload), payloadHash],
  );
  if (inserted) {
    const job = await insertJob(tx, inserted, input.deviceId, input.priority ?? 0);
    return { operation: inserted, job, created: true };
  }
  const existing = (await tx.one('SELECT * FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [input.tenantId, input.operationKey]))!;
  if (existing['payload_hash'] !== payloadHash && (opts.onPayloadMismatch ?? 'error') === 'error') {
    throw new HttpError(409, 'OPERATION_KEY_PAYLOAD_MISMATCH');
  }
  let operation = existing;
  if (existing['state'] === 'CANCELLED' || (existing['state'] === 'FAILED' && opts.reopenFailed === true)) {
    const reopened = await reopenStoppedOperation(tx, existing, input, payloadHash, opts.actor ?? { type: 'system', id: null });
    if (reopened) return reopened;
    // Not reopened: maybe a concurrent request reopened it first; return the operation as it is now.
    operation = (await tx.one('SELECT * FROM business_operations WHERE operation_id = $1', [existing['operation_id']]))!;
  }
  const job = await latestJob(tx, operation['operation_id']);
  return { operation, job: job!, created: false };
}

const latestJob = (tx: Db, operationId: string) =>
  tx.one('SELECT * FROM jobs WHERE operation_id = $1 ORDER BY created_at DESC, job_id DESC LIMIT 1', [operationId]);

/** Reopens a CANCELLED or FAILED operation (the state it was read in) under the rule above, or returns null. */
async function reopenStoppedOperation(
  tx: Db,
  existing: Row,
  input: OperationInput,
  payloadHash: string,
  actor: { type: string; id: string | null },
): Promise<OperationResult | null> {
  const stoppedState: 'CANCELLED' | 'FAILED' = existing['state'];
  // Lock the operation so two re-requests cannot both reopen it; the second sees PENDING and dedupes onto the new job.
  const locked = await tx.one('SELECT * FROM business_operations WHERE operation_id = $1 AND state = $2 FOR UPDATE', [existing['operation_id'], stoppedState]);
  if (!locked) return null;
  const previous = await latestJob(tx, locked['operation_id']);
  if (!previous || (previous['state'] !== 'CANCELLED' && previous['state'] !== 'FAILED')) return null;
  // FAILED tickets provably sent nothing or were reconciled as definitively absent; every other state is off limits.
  const live = await tx.one("SELECT 1 FROM jobs WHERE operation_id = $1 AND state NOT IN ('CANCELLED', 'FAILED') LIMIT 1", [locked['operation_id']]);
  if (live) return null;
  const operation = (await tx.one(
    `UPDATE business_operations SET state = 'PENDING', payload = $2::jsonb, payload_hash = $3, updated_at = now()
     WHERE operation_id = $1 RETURNING *`,
    [locked['operation_id'], JSON.stringify(input.payload), payloadHash],
  ))!;
  const job = await insertJob(tx, operation, input.deviceId, input.priority ?? 0);
  await audit(tx, {
    tenantId: operation['tenant_id'],
    actorType: actor.type,
    actorId: actor.id,
    action: 'OPERATION_REREQUESTED',
    target: operation['operation_id'],
    data: {
      operation_key: operation['operation_key'],
      previous_state: stoppedState,
      previous_job_id: previous['job_id'],
      previous_reason: previous['failure_reason'] ?? null,
      // The names the cancelled reopen has always written, kept for readers of older entries.
      ...(stoppedState === 'CANCELLED' ? { cancelled_job_id: previous['job_id'], cancelled_reason: previous['failure_reason'] ?? null } : {}),
      job_id: job['job_id'],
    },
  });
  return { operation, job, created: true };
}

async function insertJob(tx: Db, operation: Row, deviceId: string, priority: number): Promise<Row> {
  return (await tx.one(
    `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state, priority)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, 'QUEUED', $12) RETURNING *`,
    [
      newId('job'),
      operation['tenant_id'],
      operation['dealership_id'],
      deviceId,
      operation['account_id'],
      operation['operation_id'],
      operation['kind'],
      operation['target_key'],
      SIDE_EFFECT_KINDS.has(operation['kind']),
      JSON.stringify(operation['payload']),
      operation['payload_hash'],
      priority,
    ],
  ))!;
}

/*
 * Request paths lock in the order documented in onboarding.ts: the account (FOR KEY SHARE), then its device (FOR KEY
 * SHARE), then the job is inserted. KEY SHARE on the account waits for a move, rename or disable (FOR UPDATE) to commit
 * and then reads the account's new device and handle; KEY SHARE on the device waits for a revoke (FOR UPDATE), which
 * then reads REVOKED here. A revoke that comes later waits for this transaction and cancels the job it queued.
 */

/** Locks the account FOR KEY SHARE: a move, rename or disable that committed first is seen, a later one waits. */
async function lockAccount(tx: Db, accountId: string): Promise<Row | undefined> {
  return tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR KEY SHARE', [accountId]);
}

/** Locks the device work is queued on (FOR KEY SHARE: holds off revokeDevice, not heartbeats). Refuses a REVOKED one. */
export async function lockWorkDevice(tx: Db, deviceId: string): Promise<Row> {
  const device = await tx.one('SELECT device_id, status FROM devices WHERE device_id = $1 FOR KEY SHARE', [deviceId]);
  if (!device) throw notFound('NO_SUCH_DEVICE');
  if (device['status'] === 'REVOKED') throw new HttpError(409, 'DEVICE_REVOKED');
  return device;
}

/** Staff reach their tenant's accounts; an account on a gated platform only through the pilot gate (pilot-gate.ts). */
export async function loadAccountForStaff(tx: Db, cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<Row> {
  const account = await lockAccount(tx, accountId);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  gateWork(account, await staffRequester(tx, account));
  await lockWorkDevice(tx, account['device_id']);
  return account;
}

export async function loadListingForStaff(
  tx: Db,
  cloud: Cloud,
  staff: StaffPrincipal,
  listingId: string,
): Promise<{ listing: Row; account: Row; vehicle: Row }> {
  const listing = await tx.one('SELECT * FROM listings WHERE listing_id = $1 FOR UPDATE', [listingId]);
  if (!listing) throw notFound('NO_SUCH_LISTING');
  assertTenantAccess(staff, listing['tenant_id']);
  const account = (await lockAccount(tx, listing['account_id']))!;
  gateWork(account, await staffRequester(tx, account));
  await lockWorkDevice(tx, account['device_id']);
  const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [listing['vehicle_id']]))!;
  return { listing, account, vehicle };
}

const operationBase = (account: Row) => ({
  tenantId: account['tenant_id'],
  dealershipId: account['dealership_id'],
  accountId: account['account_id'],
  deviceId: account['device_id'],
});

/*
 * The system principal: a cloud process acting for one dealership without a staff member, such as the listing planner.
 * It reaches only accounts, vehicles and listings of that tenant and dealership (a 404 otherwise, as for staff of
 * another tenant), and only accounts that are READY on an open platform. It shares the request cores with staff, so a
 * system request has the same operation key, target key and payload as a staff one, and the two dedupe onto each other.
 */
export interface SystemPrincipal {
  kind: 'system';
  actorId: string;
  tenantId: string;
  dealershipId: string;
  /**
   * Set only by a caller that runs the unattended Facebook pilot (pil-4a, pilot-policy.ts systemPilot). Absent: the
   * system principal never gets work on a gated platform, as before.
   */
  pilot?: SystemPilot;
}

export const LISTING_PLANNER_ACTOR_ID = 'listing-planner';

export const listingPlannerPrincipal = (tenantId: string, dealershipId: string): SystemPrincipal => ({
  kind: 'system',
  actorId: LISTING_PLANNER_ACTOR_ID,
  tenantId,
  dealershipId,
});

/**
 * pil-4d: the system principal with the unattended Facebook pilot, when the cloud runs with
 * META_LISTER_PILOT_UNATTENDED=enabled; otherwise the principal unchanged, which never gets Facebook work. `now` is
 * the clock the policy's limits are counted with (the planner passes its run time, tests inject one). Inside a
 * transaction pass it as `db`: the enabled accounts (D47, facebook_posting) are read through it.
 */
export const withSystemPilot = async (cloud: Cloud, principal: SystemPrincipal, now: () => Date = () => new Date(), db: Db = cloud.db): Promise<SystemPrincipal> =>
  cloud.config.pilotUnattended ? { ...principal, pilot: await systemPilot(cloud, now, db) } : principal;

/**
 * pil-4d: true when the unattended pilot policy is in effect for this account: the principal carries the pilot with
 * the setting on, the account is listed and on the pilot platform, and its policy row is UNATTENDED with an
 * acceptance_ref (and allows `kind`, when given). Read without a lock, to pick work: the admission
 * (admitUnattendedWork) checks all of it again under the policy row's lock.
 */
export async function unattendedPolicyInEffect(tx: Db, pilot: SystemPilot | undefined, account: Row, kind?: string): Promise<boolean> {
  if (pilot?.unattended !== true || account['platform'] !== PILOT_PLATFORM || !pilot.accountIds.includes(account['account_id'])) return false;
  const row = await tx.one(
    `SELECT 1 AS ok FROM pilot_policies WHERE account_id = $1 AND mode = 'UNATTENDED' AND btrim(coalesce(acceptance_ref, '')) <> ''
       AND ($2::text IS NULL OR $2::text = ANY(allowed_kinds))`,
    [account['account_id'], kind ?? null],
  );
  return Boolean(row);
}

/** The refusals of the Facebook pilot gate and policy (pilot-gate.ts, pilot-policy.ts) that tryPilotWork turns into a result. */
export const PILOT_REFUSALS: ReadonlySet<string> = new Set([
  'PLATFORM_NOT_OPEN',
  'WORK_PAUSED',
  'PILOT_NOT_UNATTENDED',
  'PILOT_KIND_NOT_ALLOWED',
  'PILOT_OUTSIDE_ACTIVE_HOURS',
  'VEHICLE_NOT_ASSIGNED',
  'PILOT_DAILY_LIMIT',
  'PILOT_HOURLY_LIMIT',
  'PILOT_MIN_GAP',
  'PILOT_NOT_SENT_LIMIT',
]);

/**
 * pil-4d: runs one piece of unattended pilot work inside the caller's transaction behind a savepoint. A pilot refusal
 * (409 with a PILOT_REFUSALS code) undoes only that piece (no listing, operation, job or usage row stays) and comes
 * back as { refused: code }, so a planner run or an inbox report goes on with the rest; nothing was sent, so asking
 * again later is not a retry of an external action. Any other error is thrown as it was.
 */
export async function tryPilotWork<T>(tx: Db, work: () => Promise<T>): Promise<{ done: T } | { refused: string }> {
  await tx.query('SAVEPOINT pilot_work');
  try {
    const done = await work();
    await tx.query('RELEASE SAVEPOINT pilot_work');
    return { done };
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 409 && PILOT_REFUSALS.has(err.code))) throw err;
    await tx.query('ROLLBACK TO SAVEPOINT pilot_work');
    await tx.query('RELEASE SAVEPOINT pilot_work');
    return { refused: err.code };
  }
}

/** Refusals already read in a pass, per pilot (one per planner pass) and `${accountId} ${kind}`. */
const passRefusals = new WeakMap<SystemPilot, Map<string, string>>();

/**
 * fix-cloud-freeze-planner-bloat: the refusal the system principal's unattended pilot work of `kind` on this account
 * would get now (the posting switch, a pause, the unattended policy: active hours, day limits, hourly cap and gaps),
 * read only, or null when it may go through. The planners ask this before tryPilotWork, so an account at its limit
 * costs a read per pass, not a listing, operation, job and assignment inserted and rolled back per vehicle (dead rows
 * PGlite never vacuums: the 2026-12-03 freeze). A refusal is remembered for the rest of the pass: within one pass the
 * clock stands still and usage only grows. A null is not remembered (admitted work changes the counts). The admission
 * in the job's transaction stays the authority; this only spares the attempts it would refuse anyway.
 */
export async function pilotRefusalBeforeWork(tx: Db, system: SystemPrincipal, accountId: string, kind: PolicyKind): Promise<string | null> {
  const pilot = system.pilot;
  if (!pilot) return null;
  let refusals = passRefusals.get(pilot);
  if (!refusals) passRefusals.set(pilot, (refusals = new Map()));
  const key = `${accountId} ${kind}`;
  const known = refusals.get(key);
  if (known !== undefined) return known;
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) return null;
  const refusal = (await facebookPostingOn(tx, accountId)) ? await unattendedRefusal(tx, account, kind, pilot.now()) : 'PLATFORM_NOT_OPEN';
  if (refusal !== null) refusals.set(key, refusal);
  return refusal;
}

/**
 * Platforms the system principal may create work for (defined in pilot-gate.ts). Live Marketplace publishing is an
 * unverified external gate (O01/O02), so only the controlled test app is open; any other platform is refused before a
 * listing, operation or job exists. A Facebook pilot account is open to staff (with an approval), and to the system
 * principal only through the unattended policy (pil-4a, pil-4d: withSystemPilot).
 */
export { OPEN_PLATFORMS };

const systemActor = (system: SystemPrincipal): RequestActor => ({
  type: 'system',
  id: system.actorId,
  ...(system.pilot ? { pilot: systemPilotRequest(system.pilot) } : {}),
});

const inScope = (system: SystemPrincipal, row: Row) => row['tenant_id'] === system.tenantId && row['dealership_id'] === system.dealershipId;

/** Refuses what the system principal may not queue work for, then locks the device as the staff path does. */
async function checkAccountForSystem(tx: Db, system: SystemPrincipal, account: Row): Promise<void> {
  gateWork(account, system.pilot ? { kind: 'system', pilot: system.pilot } : { kind: 'system' });
  if (account['status'] !== 'READY') throw new HttpError(409, 'ACCOUNT_NOT_READY');
  await lockWorkDevice(tx, account['device_id']);
}

async function loadAccountForSystem(tx: Db, system: SystemPrincipal, accountId: string): Promise<Row> {
  const account = await lockAccount(tx, accountId);
  if (!account || !inScope(system, account)) throw notFound('NO_SUCH_ACCOUNT');
  await checkAccountForSystem(tx, system, account);
  return account;
}

async function loadListingForSystem(tx: Db, system: SystemPrincipal, listingId: string): Promise<{ listing: Row; account: Row; vehicle: Row }> {
  const listing = await tx.one('SELECT * FROM listings WHERE listing_id = $1 FOR UPDATE', [listingId]);
  if (!listing || !inScope(system, listing)) throw notFound('NO_SUCH_LISTING');
  const account = (await lockAccount(tx, listing['account_id']))!;
  await checkAccountForSystem(tx, system, account);
  const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [listing['vehicle_id']]))!;
  return { listing, account, vehicle };
}

/*
 * The request cores. They take an account (and listing) the caller has already loaded, scoped and locked in the
 * documented order, and hold every rule that is not about who asks: the checks, the operation key, the target key and
 * the payload. The staff and system wrappers differ only in how they load and authorize.
 *
 * Each core is split in two. The prepare step holds the checks and builds the exact operation input (key, target and
 * payload); the pilot preview (previewListingWork) shows that same input without asking for it, so the payload the
 * owner approves is byte for byte the payload the request then carries.
 */

/**
 * cty-1: on a pilot account, whether the CREATE_LISTING payload with a given city is one an admin approved and has not
 * used yet (unexpired). Undefined for a testmarket account or when there is no such approval: rotation as usual. It
 * only picks among the account's active cities; consumePilotApproval still checks and uses the approval.
 */
async function approvedCreateCheck(tx: Db, account: Row, payloadWith: (location: string) => unknown): Promise<((location: string) => boolean) | undefined> {
  if (OPEN_PLATFORMS.has(account['platform'])) return undefined;
  const rows = await tx.query(
    "SELECT payload_sha256 FROM pilot_approvals WHERE account_id = $1 AND kind = 'CREATE_LISTING' AND used_job_id IS NULL AND expires_at > now()",
    [account['account_id']],
  );
  if (rows.length === 0) return undefined;
  const hashes = new Set(rows.map((r) => String(r['payload_sha256'])));
  return (location) => hashes.has(sha256Hex(canonicalJson(payloadWith(location))));
}

/**
 * Finds or opens the account's listing of the vehicle and builds its CREATE_LISTING operation input. cty-1 (D46): when
 * the account has an active allowed city, the package carries `location`, the next city in rotation (or the city the
 * listing's earlier create operation took, while it is still active); `takeCity` is the position the caller moves the
 * account's pointer to once the job exists, in the same transaction (null: nothing taken). Without cities no key. On a
 * pilot account the city of a payload an admin approved and has not used yet is kept while it is active, so a preview
 * stays valid when another listing moved the pointer before this request (the pil-3 sha check itself is unchanged).
 *
 * fix-unattended-store-description-sha (D47): `unattended` is set only for the system principal's create under the
 * unattended pilot (requestListingCreateCore). Then a package without an approved Store hash carries
 * `description_check: UNATTENDED_V1`, so the box guards and hashes the Store's own text instead of refusing
 * STORE_DESCRIPTION_SHA_MISSING (nobody approves each car once Start warm-up is pressed). An approved hash, when the
 * vehicle has one, is carried and enforced as before, without the marker. Staff and preview creates never carry it.
 */
export async function prepareListingCreate(
  tx: Db,
  account: Row,
  vehicleId: string,
  opts: { unattended?: boolean } = {},
): Promise<{ listing: Row; input: OperationInput; takeCity: number | null }> {
  const vehicle = await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]);
  if (!vehicle || vehicle['dealership_id'] !== account['dealership_id']) throw notFound('NO_SUCH_VEHICLE');
  if (vehicle['status'] === 'SOLD') throw new HttpError(409, 'VEHICLE_SOLD');
  if (vehicle['status'] === 'IN_TRANSIT') throw new HttpError(409, 'VEHICLE_IN_TRANSIT');
  let listing = await tx.one("SELECT * FROM listings WHERE account_id = $1 AND vehicle_id = $2 AND status <> 'RETIRED' FOR UPDATE", [
    account['account_id'],
    vehicle['vehicle_id'],
  ]);
  listing ??= (await tx.one(
    `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status)
     VALUES ($1, $2, $3, $4, $5, 'PENDING_CREATE') RETURNING *`,
    [newId('lst'), account['tenant_id'], account['dealership_id'], account['account_id'], vehicle['vehicle_id']],
  ))!;
  const operationKey = `create_listing:${listing['listing_id']}`;
  const earlier = await tx.one("SELECT payload->'listing'->>'location' AS location FROM business_operations WHERE tenant_id = $1 AND operation_key = $2", [
    account['tenant_id'],
    operationKey,
  ]);
  const built = await buildListingPackage(tx, await withPolicyPhotos(tx, vehicle), listing['listing_id']);
  const pkg: ListingPackage =
    opts.unattended === true && built.expected_description_sha256 === undefined ? { ...built, description_check: DESCRIPTION_CHECK_UNATTENDED } : built;
  // The key is left out without a city, so the payload keeps its exact bytes and hash.
  const payloadWith = (location: string | null) => ({ account: accountTarget(account), listing: location === null ? pkg : { ...pkg, location } });
  const city = await createLocationFor(tx, account, (earlier?.['location'] as string | null | undefined) ?? null, await approvedCreateCheck(tx, account, payloadWith));
  return {
    listing,
    input: {
      ...operationBase(account),
      kind: 'CREATE_LISTING',
      operationKey,
      targetKey: `listing:${listing['listing_id']}`,
      payload: payloadWith(city ? city.location : null),
    },
    takeCity: city?.takePosition ?? null,
  };
}

/** The UPDATE_LISTING input: one operation per (listing, vehicle version), for a LIVE listing behind its vehicle. */
export async function prepareListingUpdate(tx: Db, loaded: { listing: Row; account: Row; vehicle: Row }): Promise<OperationInput> {
  const { listing, account, vehicle } = loaded;
  const listingId: string = listing['listing_id'];
  if (listing['status'] !== 'LIVE') throw new HttpError(409, 'LISTING_NOT_LIVE');
  if (listing['verified_vehicle_version'] === vehicle['version']) throw new HttpError(409, 'LISTING_UP_TO_DATE');
  return {
    ...operationBase(account),
    kind: 'UPDATE_LISTING',
    operationKey: `update_listing:${listingId}:v${vehicle['version']}`,
    targetKey: `listing:${listingId}`,
    payload: {
      account: accountTarget(account),
      listing: await buildListingPackage(tx, vehicle, listingId),
      external_listing_id: listing['external_listing_id'],
    },
  };
}

/**
 * lst-3: the vehicle as a Facebook listing was published, from the CREATE_LISTING or UPDATE_LISTING job whose package
 * version the listing was last verified at. The page shows these values, so the worker's retire checks against them,
 * not the vehicle row (a price changed since then is not on the page yet). Null when there is no such job: the
 * payload then goes without it and the worker refuses the retire before any click.
 */
async function publishedVehicle(tx: Db, listing: Row): Promise<RetireListingPayload['vehicle'] | null> {
  if (listing['verified_vehicle_version'] === null || listing['verified_vehicle_version'] === undefined) return null;
  const row = await tx.one(
    `SELECT payload->'listing' AS pkg FROM jobs
     WHERE target_key = $1 AND kind IN ('CREATE_LISTING', 'UPDATE_LISTING') AND (payload->'listing'->>'vehicle_version')::int = $2
     ORDER BY created_at DESC, job_id DESC LIMIT 1`,
    [`listing:${listing['listing_id']}`, Number(listing['verified_vehicle_version'])],
  );
  const pkg = row?.['pkg'] as Partial<ListingPackage> | null | undefined;
  if (!pkg) return null;
  return { year: Number(pkg.year), make: String(pkg.make ?? ''), model: String(pkg.model ?? ''), price_usd: Number(pkg.price_usd) };
}

/**
 * The RETIRE_LISTING input: one operation per listing that is LIVE or RETIRING. A Facebook listing's payload also
 * carries the published vehicle (lst-3, an optional envelope field); a testmarket payload is unchanged.
 */
export async function prepareListingRetire(tx: Db, loaded: { listing: Row; account: Row; vehicle: Row }): Promise<OperationInput> {
  const { listing, account, vehicle } = loaded;
  const listingId: string = listing['listing_id'];
  if (!['LIVE', 'RETIRING'].includes(listing['status'])) throw new HttpError(409, 'LISTING_NOT_LIVE');
  const published = account['platform'] === PILOT_PLATFORM ? await publishedVehicle(tx, listing) : null;
  return {
    ...operationBase(account),
    kind: 'RETIRE_LISTING',
    operationKey: `retire_listing:${listingId}`,
    targetKey: `listing:${listingId}`,
    payload: {
      account: accountTarget(account),
      listing_id: listingId,
      external_listing_id: listing['external_listing_id'],
      vin: vehicle['vin'],
      stock_number: vehicle['stock_number'],
      ...(published ? { vehicle: published } : {}),
    },
  };
}

/** The listing cores' request options: an explicit staff request may reopen a FAILED operation (ops-1e). */
const listingRequestOptions = (actor: RequestActor): RequestOptions => ({ onPayloadMismatch: 'return_existing', actor, reopenFailed: actor.type === 'staff' });

/** The create core: finds or opens the account's listing of the vehicle and asks for its CREATE_LISTING operation. */
export async function requestListingCreateCore(tx: Db, actor: RequestActor, account: Row, vehicleId: string): Promise<OperationResult & { listing: Row }> {
  // D47: only the system principal under the unattended pilot (its admission, consumePilotApproval, is checked below in
  // this transaction: a refusal rolls the marked operation back with everything else).
  const unattended = actor.type === 'system' && actor.pilot?.requester === 'system' && account['platform'] === PILOT_PLATFORM;
  const { listing, input, takeCity } = await prepareListingCreate(tx, account, vehicleId, { unattended });
  const result = await requestOperation(tx, input, listingRequestOptions(actor));
  await consumePilotApproval(tx, account, result, actor.pilot);
  // cty-1: the city is taken only by a create that made a job, in its transaction (a refusal above rolls it back).
  if (result.created && takeCity !== null) await advanceCityRotation(tx, account['account_id'], takeCity);
  if (result.created) await audit(tx, { tenantId: account['tenant_id'], actorType: actor.type, actorId: actor.id, action: 'LISTING_REQUESTED', target: listing['listing_id'] });
  return { ...result, listing };
}

/** The update core: one operation per (listing, vehicle version), for a LIVE listing that is behind its vehicle. */
export async function requestListingUpdateCore(tx: Db, actor: RequestActor, loaded: { listing: Row; account: Row; vehicle: Row }): Promise<OperationResult> {
  const result = await requestOperation(tx, await prepareListingUpdate(tx, loaded), listingRequestOptions(actor));
  await consumePilotApproval(tx, loaded.account, result, actor.pilot);
  return result;
}

/** The retire core: one RETIRE_LISTING operation per listing; a LIVE listing becomes RETIRING. */
export async function requestListingRetireCore(
  tx: Db,
  actor: RequestActor,
  loaded: { listing: Row; account: Row; vehicle: Row },
  opts: Pick<RequestOptions, 'reopenFailed'> = {},
): Promise<OperationResult> {
  const result = await requestOperation(tx, await prepareListingRetire(tx, loaded), { ...listingRequestOptions(actor), ...opts });
  await consumePilotApproval(tx, loaded.account, result, actor.pilot);
  await tx.query("UPDATE listings SET status = 'RETIRING', updated_at = now() WHERE listing_id = $1 AND status = 'LIVE'", [loaded.listing['listing_id']]);
  return result;
}

/** Publish a vehicle from an account. Asking twice returns the same listing, operation and job. */
export async function requestListingCreate(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { accountId: string; vehicleId: string },
): Promise<OperationResult & { listing: Row }> {
  return retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) =>
      requestListingCreateCore(tx, { ...staffActor(staff), pilot: staffPilotRequest() }, await loadAccountForStaff(tx, cloud, staff, input.accountId), input.vehicleId),
    ),
  );
}

/** Push the vehicle's current version to a live listing. One operation per (listing, vehicle version). */
export async function requestListingUpdate(cloud: Cloud, staff: StaffPrincipal, listingId: string): Promise<OperationResult> {
  return cloud.db.tx(async (tx) => requestListingUpdateCore(tx, staffActor(staff), await loadListingForStaff(tx, cloud, staff, listingId)));
}

export async function requestListingRetire(cloud: Cloud, staff: StaffPrincipal, listingId: string): Promise<OperationResult> {
  return cloud.db.tx(async (tx) => requestListingRetireCore(tx, staffActor(staff), await loadListingForStaff(tx, cloud, staff, listingId)));
}

/**
 * pilot-preview for a listing kind (task pil-3): the exact payload a create, update or retire of the pilot account
 * would carry, and its sha256, for a tenant admin to approve. It creates no operation and no job. A create preview
 * opens the PENDING_CREATE listing row when there is none yet (as the request would), so the listing id inside the
 * payload, and so the hash, stays the same for the request that follows.
 */
export async function previewListingWork(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { kind: 'CREATE_LISTING'; accountId: string; vehicleId: string } | { kind: 'UPDATE_LISTING' | 'RETIRE_LISTING'; listingId: string },
): Promise<PilotPreview> {
  if (input.kind === 'CREATE_LISTING') {
    return retryOnUniqueRace(() =>
      cloud.db.tx(async (tx) => {
        const account = await loadAccountForStaff(tx, cloud, staff, input.accountId);
        await assertPilotAdmin(tx, staff, account);
        // pil-4a, D47: a vehicle not assigned to this account is refused before anything opens.
        if (staffPilotRequest().assignmentsRequired) await assertVehicleAssigned(tx, account, input.vehicleId);
        return pilotPreview(tx, staff, (await prepareListingCreate(tx, account, input.vehicleId)).input);
      }),
    );
  }
  return cloud.db.tx(async (tx) => {
    const loaded = await loadListingForStaff(tx, cloud, staff, input.listingId);
    await assertPilotAdmin(tx, staff, loaded.account);
    return pilotPreview(tx, staff, input.kind === 'UPDATE_LISTING' ? await prepareListingUpdate(tx, loaded) : await prepareListingRetire(tx, loaded));
  });
}

/*
 * The system wrappers run inside the caller's transaction and never retry: a unique race (two planner runs opening the
 * same listing) surfaces to the caller, which retries its whole transaction with retryOnUniqueRace.
 */

/** The create request of the system principal. */
export async function systemRequestListingCreate(
  tx: Db,
  system: SystemPrincipal,
  input: { accountId: string; vehicleId: string },
): Promise<OperationResult & { listing: Row }> {
  return requestListingCreateCore(tx, systemActor(system), await loadAccountForSystem(tx, system, input.accountId), input.vehicleId);
}

/** The update request of the system principal. */
export async function systemRequestListingUpdate(tx: Db, system: SystemPrincipal, listingId: string): Promise<OperationResult> {
  return requestListingUpdateCore(tx, systemActor(system), await loadListingForSystem(tx, system, listingId));
}

/** The retire request of the system principal. */
export async function systemRequestListingRetire(tx: Db, system: SystemPrincipal, listingId: string, opts: Pick<RequestOptions, 'reopenFailed'> = {}): Promise<OperationResult> {
  return requestListingRetireCore(tx, systemActor(system), await loadListingForSystem(tx, system, listingId), opts);
}

/*
 * D49 warm-up Phase 1 (task pil-phase1-saves-groups-cloud): SAVE_LISTING and JOIN_GROUP. Only the system principal
 * with the unattended pilot asks for them (the listing planner's Phase 1 pass, listing-planner/phase1.ts); staff have
 * no path (pilot-gate.ts refuses PILOT_APPROVAL_REQUIRED). Both are side-effect kinds: a durable attempt, begin-send,
 * UNKNOWN when in doubt, settled only by VERIFY_OPERATION, never sent again blindly. Refusals, in order: 404 outside the
 * principal's dealership; 409 NOT_A_FACEBOOK_ACCOUNT; the system gate (PLATFORM_NOT_OPEN, ACCOUNT_NOT_READY,
 * DEVICE_REVOKED); 409 BOX_NOT_CAPABLE unless the box's last heartbeat reports PHASE1_CAPABILITY; then the kind's own
 * checks and the unattended admission (pilot-policy.ts admitUnattendedWork: kinds, windows, day limits, the shared
 * 30-minute gap).
 */

/** True when the device's last heartbeat lists the Phase 1 capability (an older worker reports none). */
export async function deviceHasPhase1(db: Db, deviceId: string): Promise<boolean> {
  const row = await db.one('SELECT last_heartbeat FROM devices WHERE device_id = $1', [deviceId]);
  const capabilities = (row?.['last_heartbeat'] as { capabilities?: unknown } | null | undefined)?.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(PHASE1_CAPABILITY);
}

/** The claim's capability gate: true for a Phase 1 job, or the verification of one, whose box does not report it. */
const phase1HeldSql = (alias: string): string => {
  const kinds = PHASE1_KINDS.map((k) => `'${k}'`).join(', ');
  return `((${alias}.kind IN (${kinds}) OR (${alias}.kind = 'VERIFY_OPERATION' AND ${alias}.payload->>'target_kind' IN (${kinds})))
     AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.device_id = ${alias}.device_id AND jsonb_typeof(d.last_heartbeat->'capabilities') = 'array'
                      AND d.last_heartbeat->'capabilities' @> '["${PHASE1_CAPABILITY}"]'::jsonb))`;
};

/** The local calendar date (YYYY-MM-DD) of `at` in the time zone `tz`. */
export function localDate(at: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

async function loadPhase1Account(tx: Db, system: SystemPrincipal, accountId: string): Promise<Row> {
  const account = await lockAccount(tx, accountId);
  if (!account || !inScope(system, account)) throw notFound('NO_SUCH_ACCOUNT');
  if (account['platform'] !== PILOT_PLATFORM) throw new HttpError(409, 'NOT_A_FACEBOOK_ACCOUNT');
  await checkAccountForSystem(tx, system, account);
  if (!(await deviceHasPhase1(tx, account['device_id']))) throw new HttpError(409, 'BOX_NOT_CAPABLE');
  return account;
}

async function requestPhase1(
  tx: Db,
  system: SystemPrincipal,
  account: Row,
  input: Pick<OperationInput, 'kind' | 'operationKey' | 'targetKey' | 'payload'>,
): Promise<OperationResult> {
  const result = await requestOperation(tx, { ...operationBase(account), ...input }, { actor: systemActor(system) });
  await consumePilotApproval(tx, account, result, system.pilot ? systemPilotRequest(system.pilot) : undefined);
  return result;
}

/**
 * Save one vehicle listing of the account's first active city (SAVE_LISTING). `n` is the save's number on the
 * dealership's local day: the operation (and target) key is save_listing:<account>:<YYYY-MM-DD>:<n>, so a save in doubt
 * holds only itself. 409 NO_CITY without an active city.
 */
export async function systemRequestSaveListing(tx: Db, system: SystemPrincipal, input: { accountId: string; n: number }): Promise<OperationResult> {
  if (!Number.isInteger(input.n) || input.n < 1) throw new HttpError(400, 'BAD_SAVE_NUMBER');
  const account = await loadPhase1Account(tx, system, input.accountId);
  const city = await tx.one('SELECT label FROM account_cities WHERE account_id = $1 AND active ORDER BY position LIMIT 1', [account['account_id']]);
  if (!city) throw new HttpError(409, 'NO_CITY');
  const tz = String((await tx.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [account['dealership_id']]))!['timezone']);
  const day = localDate(system.pilot ? system.pilot.now() : new Date(), tz);
  const key = `save_listing:${account['account_id']}:${day}:${input.n}`;
  const payload: SaveListingPayload = { account: accountTarget(account), location: String(city['label']), category: 'vehicles', n: input.n };
  return requestPhase1(tx, system, account, { kind: 'SAVE_LISTING', operationKey: key, targetKey: key, payload });
}

/**
 * Join one of the dealership's Facebook groups (JOIN_GROUP); the operation (and target) key is
 * join_group:<account>:<group>, so each account asks to join a group once. 404 NO_SUCH_GROUP for a group of another
 * dealership; 409 GROUP_REMOVED for a removed one.
 */
export async function systemRequestJoinGroup(tx: Db, system: SystemPrincipal, input: { accountId: string; groupId: string }): Promise<OperationResult> {
  const account = await loadPhase1Account(tx, system, input.accountId);
  const group = await tx.one('SELECT * FROM facebook_groups WHERE group_id = $1 FOR KEY SHARE', [input.groupId]);
  if (!group || group['tenant_id'] !== account['tenant_id'] || group['dealership_id'] !== account['dealership_id']) throw notFound('NO_SUCH_GROUP');
  if (!group['active']) throw new HttpError(409, 'GROUP_REMOVED');
  const key = `join_group:${account['account_id']}:${group['group_id']}`;
  const payload: JoinGroupPayload = { account: accountTarget(account), group_id: group['group_id'], group_url: group['url'] };
  return requestPhase1(tx, system, account, { kind: 'JOIN_GROUP', operationKey: key, targetKey: key, payload });
}

/**
 * The only fields kept from a Phase 1 result (a VERIFIED completion or a reconciliation's target_result): the saved
 * listing's Facebook id (never the seller, title or anything else on the page) or the join state (never the group's
 * name, members or admins). 400 MISSING_SAVED_LISTING_ID or BAD_JOIN_STATE otherwise.
 */
function phase1Result(kind: string, raw: Record<string, unknown>): Record<string, unknown> {
  const extra = raw['already_done'] === true ? { already_done: true } : {};
  if (kind === 'SAVE_LISTING') {
    const savedId = raw['saved_listing_id'];
    if (typeof savedId !== 'string' || !SAVED_LISTING_ID.test(savedId)) throw new HttpError(400, 'MISSING_SAVED_LISTING_ID');
    return { saved_listing_id: savedId, ...extra };
  }
  if (!isJoinGroupState(raw['join_state'])) throw new HttpError(400, 'BAD_JOIN_STATE');
  return { join_state: raw['join_state'], ...extra };
}

/** Read the account's inbox. Read-only, so it can be retried; at most one waiting sync per account. */
export async function requestInboxSync(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<OperationResult> {
  return cloud.db.tx(async (tx) => {
    const account = await loadAccountForStaff(tx, cloud, staff, accountId);
    // A scheduled sync the unattended policy let through and that now waits for it (pil-4d, unattendedHeldSql) is not
    // returned: staff get a read of their own, which the box gets.
    const waiting = await tx.one(
      `SELECT * FROM jobs j WHERE j.account_id = $1 AND j.kind = 'SYNC_INBOX' AND j.state IN ('QUEUED', 'CLAIMED') AND NOT ${unattendedHeldSql('j', '$2')} LIMIT 1`,
      [accountId, cloud.config.pilotUnattended],
    );
    if (waiting) {
      const operation = (await tx.one('SELECT * FROM business_operations WHERE operation_id = $1', [waiting['operation_id']]))!;
      return { operation, job: waiting, created: false };
    }
    return requestOperation(tx, {
      ...operationBase(account),
      kind: 'SYNC_INBOX',
      operationKey: `sync_inbox:${accountId}:${newId('s')}`,
      targetKey: `inbox:${accountId}`,
      payload: { account: accountTarget(account) },
    }, { actor: staffActor(staff) });
  });
}

/** The inbox scheduler (ops-4, src/cloud/services/inbox-schedule.ts) acts as this system principal, one per dealership. */
export const INBOX_SCHEDULER_ACTOR_ID = 'inbox-scheduler';

export const inboxSchedulerPrincipal = (tenantId: string, dealershipId: string): SystemPrincipal => ({
  kind: 'system',
  actorId: INBOX_SCHEDULER_ACTOR_ID,
  tenantId,
  dealershipId,
});

/**
 * Operation keys of scheduled inbox syncs: `sync_inbox:auto:<account_id>:after:<operation_id>`, naming the account's
 * previous inbox sync request (staff or scheduled), or `...:first`. Staff syncs use `sync_inbox:<account_id>:...`.
 */
export const SCHEDULED_INBOX_KEY_PREFIX = 'sync_inbox:auto:';

/** Inbox job states that still hold the account's turn: a new sync is not asked for while one of these exists. */
export const LIVE_INBOX_JOB_STATES = ['QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN'] as const;

/** A session state the box reported that means the account must not be used until its owner signs in again. */
export const isSessionProblem = (state: unknown): boolean => typeof state === 'string' && state !== 'LOGGED_IN';

export type ScheduledInboxSkip = 'NOT_READY' | 'DEVICE_NOT_USABLE' | 'SESSION_PROBLEM' | 'LIVE_JOB' | 'RECENTLY_REQUESTED' | 'PAUSED';

/**
 * The scheduled inbox sync of the system principal, inside the caller's transaction. The scheduler picked the account
 * from a read without locks, so every rule is checked again here under the account's lock: READY on an open platform,
 * its box ACTIVE and seen within onlineWithinSeconds, no session problem in the box's last report, no live inbox job,
 * no inbox sync (staff or scheduled) asked for after notRequestedSince, and no pause of the dealership or the platform
 * (controls.ts, ops-3). A rule that no longer holds returns a skip
 * and writes nothing; an account outside the principal's tenant and dealership is a 404.
 *
 * The account is locked FOR NO KEY UPDATE (not KEY SHARE as the staff path does), so two schedulers, in one process or
 * two clouds on one database, take turns: the second then sees the first one's job and skips. The lock order is the
 * documented one (account, then device, then the job insert), and the staff path's KEY SHARE does not wait for it.
 * The operation key names the request it follows, so two schedulers that read the same last request dedupe on the
 * key as well, without trusting any clock.
 * Nothing is audited per job (a request every few minutes per account would drown the log); the scheduler logs counts.
 */
export async function systemRequestScheduledInboxSync(
  tx: Db,
  system: SystemPrincipal,
  input: { accountId: string; notRequestedSince: string; onlineWithinSeconds: number },
): Promise<OperationResult | { skipped: ScheduledInboxSkip; created: false }> {
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR NO KEY UPDATE', [input.accountId]);
  if (!account || !inScope(system, account)) throw notFound('NO_SUCH_ACCOUNT');
  const skip = (skipped: ScheduledInboxSkip) => ({ skipped, created: false as const });
  // The scheduler is the system principal: never a gated platform, except a Facebook pilot account whose unattended
  // policy is in effect (pil-4d). An inbox sync only reads, so the policy's limits do not count it.
  const open = OPEN_PLATFORMS.has(account['platform']) || (await unattendedPolicyInEffect(tx, system.pilot, account));
  if (!open || account['status'] !== 'READY') return skip('NOT_READY');
  // A pause (ops-3) stops the scheduler too, although an inbox sync only reads: staff can still ask for one by hand.
  if ((await activePause(tx, account['tenant_id'], account['dealership_id'])) !== null) return skip('PAUSED');
  const device = await tx.one(
    `SELECT status, tenant_id, dealership_id, last_heartbeat, (last_seen_at > now() - make_interval(secs => $2)) AS online
     FROM devices WHERE device_id = $1 FOR KEY SHARE`,
    [account['device_id'], input.onlineWithinSeconds],
  );
  if (!device || device['status'] !== 'ACTIVE' || device['online'] !== true || !inScope(system, device)) return skip('DEVICE_NOT_USABLE');
  const reports = (device['last_heartbeat'] as { accounts?: unknown } | null)?.accounts;
  const report = Array.isArray(reports) ? reports.find((r) => (r as { account_id?: unknown })?.account_id === input.accountId) : undefined;
  if (isSessionProblem((report as { session_state?: unknown } | undefined)?.session_state)) return skip('SESSION_PROBLEM');
  const live = await tx.one("SELECT 1 FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX' AND state = ANY($2::text[]) LIMIT 1", [
    input.accountId,
    [...LIVE_INBOX_JOB_STATES],
  ]);
  if (live) return skip('LIVE_JOB');
  const last = await tx.one(
    `SELECT operation_id, (created_at > $3::timestamptz) AS recent FROM business_operations
     WHERE tenant_id = $1 AND account_id = $2 AND kind = 'SYNC_INBOX' ORDER BY created_at DESC, operation_id DESC LIMIT 1`,
    [account['tenant_id'], input.accountId, input.notRequestedSince],
  );
  if (last?.['recent'] === true) return skip('RECENTLY_REQUESTED');
  const result = await requestOperation(tx, {
    ...operationBase(account),
    kind: 'SYNC_INBOX',
    operationKey: `${SCHEDULED_INBOX_KEY_PREFIX}${input.accountId}:${last ? `after:${last['operation_id']}` : 'first'}`,
    targetKey: `inbox:${input.accountId}`,
    payload: { account: accountTarget(account) },
  }, { actor: systemActor(system) });
  if (!OPEN_PLATFORMS.has(account['platform']) && result.created) {
    // pil-4d: the unattended policy let this read through, so it gets a usage row like the writes it lets through
    // (kind SYNC_INBOX, which no create or reply limit counts). claimJob then holds it while that policy is off
    // (unattendedHeldSql): turning unattended off, or starting without the setting, stops the scheduled reads too.
    await tx.query(
      `INSERT INTO pilot_usage (usage_id, tenant_id, dealership_id, account_id, kind, job_id, used_at) VALUES ($1, $2, $3, $4, 'SYNC_INBOX', $5, $6::timestamptz)`,
      [newId('pus'), account['tenant_id'], account['dealership_id'], account['account_id'], result.job['job_id'], system.pilot!.now().toISOString()],
    );
  }
  return result;
}

/** Ask the worker to look (read-only) whether an UNKNOWN job's effect exists. Never repeats the effect itself. */
export async function requestReconcile(cloud: Cloud, staff: StaffPrincipal, jobId: string): Promise<OperationResult> {
  return cloud.db.tx(async (tx) => {
    const target = await tx.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]);
    if (!target) throw notFound('NO_SUCH_JOB');
    assertTenantAccess(staff, target['tenant_id']);
    if (target['state'] !== 'UNKNOWN') throw new HttpError(409, 'JOB_NOT_UNKNOWN');
    const waiting = await tx.one(
      "SELECT * FROM jobs WHERE kind = 'VERIFY_OPERATION' AND state IN ('QUEUED', 'CLAIMED') AND payload->>'target_job_id' = $1 LIMIT 1",
      [jobId],
    );
    if (waiting) {
      const operation = (await tx.one('SELECT * FROM business_operations WHERE operation_id = $1', [waiting['operation_id']]))!;
      return { operation, job: waiting, created: false };
    }
    const previous = await tx.one<{ n: number }>("SELECT count(*)::int AS n FROM business_operations WHERE kind = 'VERIFY_OPERATION' AND payload->>'target_job_id' = $1", [jobId]);
    const account = (await lockAccount(tx, target['account_id']))!;
    gateWork(account, await staffRequester(tx, account));
    await lockWorkDevice(tx, target['device_id']);
    return requestOperation(tx, {
      ...operationBase(account),
      deviceId: target['device_id'],
      kind: 'VERIFY_OPERATION',
      operationKey: `verify:${jobId}:${(previous?.n ?? 0) + 1}`,
      targetKey: target['target_key'],
      priority: 10,
      payload: { account: accountTarget(account), target_job_id: jobId, target_kind: target['kind'], target_payload: target['payload'] },
    }, { actor: staffActor(staff) });
  });
}

export const UNKNOWN_WATCH_ACTOR_ID = 'unknown-watch';

/** #369 / D88: the unknown watch's system principal; pass it through withSystemPilot for Facebook accounts. */
export const unknownWatchPrincipal = (tenantId: string, dealershipId: string): SystemPrincipal => ({
  kind: 'system',
  actorId: UNKNOWN_WATCH_ACTOR_ID,
  tenantId,
  dealershipId,
});

/** The operation key of a job's n-th automatic look (#369, D94). Staff checks count up from 1 and never clash. */
export const autoVerifyKey = (jobId: string, n: number) => (n === 1 ? `verify:${jobId}:auto` : `verify:${jobId}:auto:${n}`);

/**
 * #369 / D88, D94: the system's "Check what happened": requestReconcile for the unknown watch, which decides when a look
 * is due. One look at a time: a check already waiting for the job is returned instead. Refused, as any system work,
 * outside the principal's dealership (404), when the job is not UNKNOWN (409), on a gated platform without the unattended
 * pilot (409 PLATFORM_NOT_OPEN), when the account is not READY or the work is paused (409): the caller opens a card.
 */
export async function systemRequestReconcile(cloud: Cloud, system: SystemPrincipal, jobId: string): Promise<OperationResult> {
  return retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) => {
      const target = await tx.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]);
      if (!target || !inScope(system, target)) throw notFound('NO_SUCH_JOB');
      if (target['state'] !== 'UNKNOWN') throw new HttpError(409, 'JOB_NOT_UNKNOWN');
      const account = (await lockAccount(tx, target['account_id']))!;
      const waiting = await tx.one(
        "SELECT * FROM jobs WHERE kind = 'VERIFY_OPERATION' AND state IN ('QUEUED', 'CLAIMED') AND payload->>'target_job_id' = $1 LIMIT 1",
        [jobId],
      );
      if (waiting) {
        const operation = (await tx.one('SELECT * FROM business_operations WHERE operation_id = $1', [waiting['operation_id']]))!;
        return { operation, job: waiting, created: false };
      }
      await checkAccountForSystem(tx, system, account);
      const asked = (await tx.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM business_operations WHERE tenant_id = $1 AND kind = 'VERIFY_OPERATION' AND starts_with(operation_key, $2)",
        [target['tenant_id'], autoVerifyKey(jobId, 1)],
      ))!.n;
      return requestOperation(tx, {
        ...operationBase(account),
        deviceId: target['device_id'],
        kind: 'VERIFY_OPERATION',
        operationKey: autoVerifyKey(jobId, asked + 1),
        targetKey: target['target_key'],
        priority: 10,
        payload: { account: accountTarget(account), target_job_id: jobId, target_kind: target['kind'], target_payload: target['payload'] },
      }, { actor: systemActor(system) });
    }),
  );
}

function envelopeFor(cloud: Cloud, row: Row): JobEnvelope {
  return {
    envelope_version: ENVELOPE_VERSION,
    job_id: row['job_id'],
    operation_id: row['operation_id'],
    kind: row['kind'],
    tenant_id: row['tenant_id'],
    dealership_id: row['dealership_id'],
    device_id: row['device_id'],
    account_id: row['account_id'],
    attempt_no: row['attempt_no'],
    payload: row['payload'],
    payload_hash: row['payload_hash'],
    lease: leaseFor(cloud, row),
    // D47: the cloud's Facebook posting decision, only for a facebook_marketplace account (additive, see protocol.ts).
    ...(row['account_platform'] === PILOT_PLATFORM ? { facebook_posting: row['facebook_posting_on'] === true } : {}),
  };
}

function leaseFor(cloud: Cloud, row: Row): Lease {
  return signLease(cloud.config, {
    job_id: row['job_id'],
    attempt_no: row['attempt_no'],
    device_id: row['device_id'],
    account_id: row['account_id'],
    operation_id: row['operation_id'],
    payload_hash: row['payload_hash'],
    issued_at: iso(row['issued_at']),
    expires_at: iso(row['lease_expires_at']),
  });
}

/**
 * Hands the device its next job, if any. Skips accounts that are not READY, accounts that already have an active job,
 * and targets that have an UNKNOWN job (except the VERIFY jobs that resolve them).
 *
 * While the job's dealership or the platform is paused (controls.ts, ops-3), no side-effect job is handed out; it
 * stays QUEUED and is handed out after resume, as before. Read-only jobs still are: VERIFY_OPERATION is how an UNKNOWN
 * outcome is settled (by a read, never by sending again), and an inbox sync or session check only reads. A job
 * already handed out (CLAIMED or SENDING) is never touched here, so a send in progress settles as usual.
 *
 * While an admin holds the account through take control (liv-3, live-view.ts), no job of it is handed out at all. The
 * key-share lock on the account row closes the race with takeControl, which locks that row FOR UPDATE before it checks
 * for a running job: a claim either commits first (and take control sees the CLAIMED job) or skips the account.
 */
export async function claimJob(cloud: Cloud, device: DevicePrincipal, opts: { availableAccountIds?: string[] } = {}): Promise<JobEnvelope | null> {
  try {
    return await cloud.db.tx(async (tx) => {
      const row = await tx.one(
        `WITH candidate AS (
           SELECT j.job_id FROM jobs j JOIN accounts a ON a.account_id = j.account_id
           WHERE j.device_id = $1 AND j.state = 'QUEUED' AND a.status = 'READY'
             AND (a.platform = ANY($4::text[]) OR (a.platform = $5 AND ${facebookPostingOnSql('a')}))
             AND NOT ${unattendedHeldSql('j', '$6')}
             AND ($2::text[] IS NULL OR j.account_id = ANY($2::text[]))
             AND (NOT j.has_side_effect OR NOT ${pausedScopeSql('j')})
             AND NOT EXISTS (SELECT 1 FROM jobs b WHERE b.account_id = j.account_id AND b.state IN ('CLAIMED', 'SENDING'))
             AND NOT ${controlHeldSql('j')}
             AND NOT ${phase1HeldSql('j')}
             AND (j.kind = 'VERIFY_OPERATION' OR NOT EXISTS (
                   SELECT 1 FROM jobs u WHERE u.account_id = j.account_id AND u.target_key = j.target_key AND u.state = 'UNKNOWN'))
           ORDER BY j.priority DESC, j.created_at, j.job_id
           LIMIT 1
           FOR UPDATE OF j SKIP LOCKED FOR KEY SHARE OF a SKIP LOCKED
         )
         UPDATE jobs SET state = 'CLAIMED', attempt_no = jobs.attempt_no + 1,
                lease_expires_at = now() + make_interval(secs => CASE WHEN jobs.kind = 'SYNC_INBOX' THEN GREATEST($3::int, ${INBOX_READ_LEASE_SECONDS}) ELSE $3::int END), updated_at = now()
         FROM candidate WHERE jobs.job_id = candidate.job_id
         RETURNING jobs.*, now() AS issued_at,
                   (SELECT platform FROM accounts WHERE account_id = jobs.account_id) AS account_platform,
                   ${facebookPostingOnSql('jobs')} AS facebook_posting_on`,
        [
          device.deviceId,
          opts.availableAccountIds ?? null,
          cloud.config.claimLeaseSeconds,
          // The pilot gate holds at hand-out too: a queued job on a gated platform waits unless its account's Facebook
          // posting switch is on (D47), so switching it off also holds Facebook work already queued, at once. A CLAIMED
          // or SENDING job is not touched, and an UNKNOWN one stays UNKNOWN.
          [...OPEN_PLATFORMS],
          PILOT_PLATFORM,
          // A job the unattended policy let through waits while that policy is off (pil-4a, unattendedHeldSql).
          cloud.config.pilotUnattended,
        ],
      );
      if (!row) return null;
      await audit(tx, { tenantId: row['tenant_id'], actorType: 'device', actorId: device.deviceId, action: 'JOB_CLAIMED', target: row['job_id'], data: { attempt_no: row['attempt_no'] } });
      return envelopeFor(cloud, row);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return null; // another claim for the same account won the race
    throw err;
  }
}

async function lockDeviceJob(tx: Db, device: DevicePrincipal, jobId: string, attemptNo: number): Promise<Row> {
  const job = await tx.one('SELECT *, (lease_expires_at > now()) AS lease_valid FROM jobs WHERE job_id = $1 AND device_id = $2 FOR UPDATE', [
    jobId,
    device.deviceId,
  ]);
  if (!job) throw notFound('NO_SUCH_JOB');
  if (job['attempt_no'] !== attemptNo) throw new HttpError(409, 'STALE_ATTEMPT');
  return job;
}

/** The fencing gate in front of every external effect. */
export async function beginSend(cloud: Cloud, device: DevicePrincipal, jobId: string, attemptNo: number): Promise<{ lease: Lease }> {
  return cloud.db.tx(async (tx) => {
    const job = await lockDeviceJob(tx, device, jobId, attemptNo);
    if (!job['has_side_effect']) throw new HttpError(409, 'NOT_A_SIDE_EFFECT_JOB');
    if (job['state'] !== 'CLAIMED' && job['state'] !== 'SENDING') throw new HttpError(409, 'STALE_ATTEMPT');
    if (job['state'] === 'CLAIMED' && !job['lease_valid']) throw new HttpError(409, 'LEASE_EXPIRED');
    const row = await tx.one(
      `UPDATE jobs SET state = 'SENDING', lease_expires_at = now() + make_interval(secs => $2), updated_at = now()
       WHERE job_id = $1 RETURNING *, now() AS issued_at`,
      [jobId, cloud.config.sendLeaseSeconds],
    );
    await audit(tx, { tenantId: job['tenant_id'], actorType: 'device', actorId: device.deviceId, action: 'JOB_BEGIN_SEND', target: jobId, data: { attempt_no: attemptNo } });
    return { lease: leaseFor(cloud, row!) };
  });
}

/** Worker progress events. Idempotent per (job, attempt, seq); they also keep an active lease alive. */
export async function recordEvents(cloud: Cloud, device: DevicePrincipal, jobId: string, body: JobEvents): Promise<{ accepted: number }> {
  return cloud.db.tx(async (tx) => {
    const job = await lockDeviceJob(tx, device, jobId, body.attempt_no);
    let accepted = 0;
    for (const event of body.events) {
      const row = await tx.one(
        `INSERT INTO job_events (job_id, attempt_no, seq, event_type, data, occurred_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT DO NOTHING RETURNING seq`,
        [jobId, body.attempt_no, event.seq, event.type, JSON.stringify(event.data ?? {}), event.at],
      );
      if (row) accepted++;
    }
    if (job['state'] === 'CLAIMED' || job['state'] === 'SENDING') {
      const seconds = job['state'] === 'SENDING' ? cloud.config.sendLeaseSeconds : cloud.config.claimLeaseSeconds;
      await tx.query('UPDATE jobs SET lease_expires_at = GREATEST(lease_expires_at, now() + make_interval(secs => $2)), updated_at = now() WHERE job_id = $1', [jobId, seconds]);
    }
    return { accepted };
  });
}

export async function completeJob(cloud: Cloud, device: DevicePrincipal, jobId: string, report: CompletionReport): Promise<{ state: string; duplicate?: boolean }> {
  return cloud.db.tx(async (tx) => {
    const job = await lockDeviceJob(tx, device, jobId, report.attempt_no);
    if (job['last_completed_attempt'] === report.attempt_no && job['last_completed_outcome'] === report.outcome) {
      return { state: job['state'], duplicate: true };
    }
    let state: string;
    if (report.outcome === 'VERIFIED') state = await completeVerified(tx, cloud, job, report);
    else if (report.outcome === 'UNKNOWN' && job['has_side_effect']) state = await completeUnknown(tx, job, report);
    else state = await completeNotSent(tx, cloud, job, report);
    await tx.query('UPDATE jobs SET last_completed_attempt = $2, last_completed_outcome = $3 WHERE job_id = $1', [jobId, report.attempt_no, report.outcome]);
    await audit(tx, {
      tenantId: job['tenant_id'],
      actorType: 'device',
      actorId: device.deviceId,
      action: 'JOB_COMPLETED',
      target: jobId,
      data: { attempt_no: report.attempt_no, outcome: report.outcome, reason: report.reason ?? null, state },
    });
    return { state };
  });
}

async function setOperationState(tx: Db, operationId: string, state: string): Promise<void> {
  await tx.query('UPDATE business_operations SET state = $2, updated_at = now() WHERE operation_id = $1', [operationId, state]);
}

async function completeVerified(tx: Db, cloud: Cloud, job: Row, report: CompletionReport): Promise<string> {
  const reported = report.result ?? {};
  // D49: a Phase 1 result keeps only its own field (phase1Result); nothing else the worker saw is stored.
  const result = isPhase1Kind(job['kind']) ? phase1Result(job['kind'], reported) : reported;
  if (!['CLAIMED', 'SENDING', 'UNKNOWN'].includes(job['state'])) throw new HttpError(409, 'INVALID_TRANSITION');
  // A side effect claimed as done without begin-send is only acceptable when the worker found it already done.
  if (job['has_side_effect'] && job['state'] === 'CLAIMED' && result['already_done'] !== true) throw new HttpError(409, 'SEND_NOT_STARTED');
  if (job['kind'] === 'CREATE_LISTING' && typeof result['external_listing_id'] !== 'string') throw new HttpError(400, 'MISSING_EXTERNAL_LISTING_ID');
  await tx.query(
    `UPDATE jobs SET state = 'VERIFIED', result = $2::jsonb, failure_reason = NULL, lease_expires_at = NULL, finished_at = now(), updated_at = now()
     WHERE job_id = $1`,
    [job['job_id'], JSON.stringify(result)],
  );
  await setOperationState(tx, job['operation_id'], 'DONE');
  await applyVerifiedEffects(tx, cloud, job, result);
  return 'VERIFIED';
}

async function completeUnknown(tx: Db, job: Row, report: CompletionReport): Promise<string> {
  if (!['CLAIMED', 'SENDING', 'UNKNOWN'].includes(job['state'])) throw new HttpError(409, 'INVALID_TRANSITION');
  await tx.query(
    `UPDATE jobs SET state = 'UNKNOWN', failure_reason = $2, result = $3::jsonb, lease_expires_at = NULL, updated_at = now() WHERE job_id = $1`,
    [job['job_id'], report.reason ?? 'OUTCOME_UNKNOWN', JSON.stringify(isPhase1Kind(job['kind']) ? {} : (report.result ?? {}))],
  );
  await markInDoubt(tx, job);
  return 'UNKNOWN';
}

async function markInDoubt(tx: Db, job: Row): Promise<void> {
  await setOperationState(tx, job['operation_id'], 'IN_DOUBT');
  if (job['kind'] === 'CREATE_LISTING') {
    await tx.query("UPDATE listings SET status = 'UNKNOWN', updated_at = now() WHERE listing_id = $1", [job['payload'].listing.listing_id]);
  }
}

/** A machine code a worker reports: upper case, digits, '_' and ':'. Anything else is free text and never stored. */
const NOT_SENT_CODE = /^[A-Z][A-Z0-9_:]{0,120}$/;
/** An old worker's (1122d98 and before) not-sent error: `<Name>Error: <CODE>`, nothing more. */
const OLD_WORKER_ERROR = /^\w*Error: ([A-Z][A-Z0-9_:]{0,120})$/;

/**
 * fix-unattended-store-description-sha: the machine code of a not-sent report, for the job's result and the dashboard
 * (Problems page, job page). A new worker sends `code`; an old one only `error` as "Error: CODE", read the same way.
 * null for free text (which may hold page text or a URL): nothing of it is stored.
 */
export function notSentCode(result: Record<string, unknown> | null | undefined): string | null {
  if (!result) return null;
  const code = result['code'];
  if (typeof code === 'string') return NOT_SENT_CODE.test(code) ? code : null;
  const error = result['error'];
  if (typeof error !== 'string') return null;
  return OLD_WORKER_ERROR.exec(error)?.[1] ?? null;
}

/** An old worker's (1122d98 and before) inbox read that stopped on the page layout, reported as a network failure. */
const OLD_WORKER_INBOX_LAYOUT = /^\w*Error: FACEBOOK_INBOX_UNAVAILABLE:([a-z_]{1,40})$/;

/**
 * fix-inbox-layout-unsupported: the not-sent reason of an inbox read. A new worker reports INBOX_LAYOUT_UNSUPPORTED itself;
 * an old one reports NETWORK_BEFORE_SEND with "Error: FACEBOOK_INBOX_UNAVAILABLE:<layout reason>", read the same way so
 * the round is not retried four times on a page that will look the same. Any other report is unchanged.
 */
function inboxNotSent(job: Row, reason: string, result: Record<string, unknown> | undefined): { reason: string; code?: string } {
  if (job['kind'] !== 'SYNC_INBOX' || reason !== 'NETWORK_BEFORE_SEND') return { reason };
  const error = result?.['error'];
  const layout = typeof error === 'string' ? OLD_WORKER_INBOX_LAYOUT.exec(error)?.[1] : undefined;
  return layout !== undefined && isInboxLayoutReadReason(layout) ? { reason: INBOX_LAYOUT_NOT_SENT_REASON, code: inboxLayoutCode(layout) } : { reason };
}

/** The worker's code for a Facebook block or rate-limit page (facebook_inbox_read.ts and the other adapters). */
export const RESTRICTED_CODE = 'FACEBOOK_ACCOUNT_RESTRICTED';

async function completeNotSent(tx: Db, cloud: Cloud, job: Row, report: CompletionReport): Promise<string> {
  if (!['CLAIMED', 'SENDING'].includes(job['state'])) throw new HttpError(409, 'INVALID_TRANSITION');
  const inbox = inboxNotSent(job, report.reason ?? 'NOT_SENT', report.result);
  const reason = inbox.reason;
  if (reason === 'ACCOUNT_NOT_READY') {
    // M10: the account needs its owner (login, security check, wrong account). Pause it; the job waits, no retry used.
    await pauseAccount(tx, job['account_id'], report.session_state ?? reason);
    await requeue(tx, job, reason, job['not_sent_retries']);
    return 'QUEUED';
  }
  // Facebook shows a block or rate-limit page for this account (seen live 2026-12-04: "You're Temporarily Blocked",
  // after which the box loaded the block page about 110 more times in two hours). The account is paused like any other
  // account that needs its owner: no read, reply or post is handed out for it until staff marks it ready again or
  // the salesperson signs in. The job itself ends as before.
  if ((inbox.code ?? notSentCode(report.result)) === RESTRICTED_CODE) await pauseAccount(tx, job['account_id'], RESTRICTED_CODE);
  const retries = job['not_sent_retries'] + 1;
  if (FINAL_NOT_SENT_REASONS.has(reason) || retries > cloud.config.maxNotSentRetries) {
    // Only the code and the worker's after-MAYBE_SENT flag are kept (the planner reads the flag: such a listing is never
    // released). Neither: no result, as before. Free text is never stored. An inbox layout stop also keeps the structural
    // record of the page, sanitised again here (no text, no names), for the Problems and job pages.
    const code = inbox.code ?? notSentCode(report.result);
    const afterMaybeSent = report.result?.['after_maybe_sent'] === true;
    const layout = reason === INBOX_LAYOUT_NOT_SENT_REASON ? sanitizeInboxLayout(report.result?.['inbox_layout']) : null;
    const result =
      code === null && !afterMaybeSent && layout === null
        ? null
        : { ...(code === null ? {} : { code }), ...(afterMaybeSent ? { after_maybe_sent: true } : {}), ...(layout === null ? {} : { inbox_layout: layout }) };
    await tx.query(
      `UPDATE jobs SET state = 'FAILED', failure_reason = $2, not_sent_retries = $3, result = $4, lease_expires_at = NULL, finished_at = now(), updated_at = now()
       WHERE job_id = $1`,
      [job['job_id'], reason, retries, result === null ? null : JSON.stringify(result)],
    );
    await setOperationState(tx, job['operation_id'], 'FAILED');
    return 'FAILED';
  }
  await requeue(tx, job, reason, retries);
  return 'QUEUED';
}

async function requeue(tx: Db, job: Row, reason: string, retries: number): Promise<void> {
  // Never back into the queue of a revoked computer: no worker would claim it. The job stays as it is (409).
  await lockWorkDevice(tx, job['device_id']);
  await tx.query(
    `UPDATE jobs SET state = 'QUEUED', failure_reason = $2, not_sent_retries = $3, lease_expires_at = NULL, updated_at = now() WHERE job_id = $1`,
    [job['job_id'], reason, retries],
  );
}

/**
 * An inbox read reports nothing until it ends, and on a real inbox it takes about a minute (seen live 2026-12-04: the
 * 60 s claim lease ran out, the finished read's report was refused and the read ran again, two or three times). It
 * sends nothing, so its claim simply lasts as long as the read may (the reader's own limit is 180 s).
 */
export const INBOX_READ_LEASE_SECONDS = 240;

/** D47: the sha256 of the description the box typed, as it reported it; null when absent or not 64 lower-case hex. */
const typedDescriptionSha = (result: Record<string, unknown>): string | null => {
  const sha = result['description_sha256'];
  return typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha) ? sha : null;
};

export async function applyVerifiedEffects(tx: Db, cloud: Cloud, job: Row, result: Record<string, unknown>): Promise<void> {
  const payload = job['payload'];
  switch (job['kind'] as JobKind) {
    case 'CREATE_LISTING':
      await tx.query(
        `UPDATE listings SET status = 'LIVE', external_listing_id = $2, external_url = $3, verified_vehicle_version = $4,
           description_sha256 = $5, last_verified_at = now(), updated_at = now() WHERE listing_id = $1`,
        [payload.listing.listing_id, result['external_listing_id'], result['external_url'] ?? null, payload.listing.vehicle_version, typedDescriptionSha(result)],
      );
      break;
    case 'UPDATE_LISTING':
      await tx.query(
        "UPDATE listings SET status = 'LIVE', verified_vehicle_version = $2, last_verified_at = now(), updated_at = now() WHERE listing_id = $1",
        [payload.listing.listing_id, payload.listing.vehicle_version],
      );
      break;
    case 'RETIRE_LISTING':
      await tx.query("UPDATE listings SET status = 'RETIRED', last_verified_at = now(), updated_at = now() WHERE listing_id = $1", [payload.listing_id]);
      break;
    case 'SEND_REPLY':
      await tx.query("UPDATE leads SET status = 'REPLIED', updated_at = now() WHERE lead_id = $1", [payload.lead_id]);
      break;
    case 'VERIFY_OPERATION':
      await resolveReconciliation(tx, cloud, job, result);
      break;
    case 'SYNC_INBOX':
      break;
    case 'JOIN_GROUP':
      // The job row carries the account's tenant, dealership and id, which is all recordGroupJoin reads.
      await recordGroupJoin(tx, { account: job, groupId: payload.group_id, state: result['join_state'] as JoinGroupState, jobId: job['job_id'] });
      break;
    case 'SAVE_LISTING':
      break;
  }
}

/** Cancels the checks of a settled job that still wait for the box (they would only read again). Returns their ids. */
export async function cancelWaitingChecks(tx: Db, targetJobId: string, reason: string): Promise<string[]> {
  const checks = await tx.query<{ job_id: string; operation_id: string }>(
    `UPDATE jobs SET state = 'CANCELLED', failure_reason = $2, lease_expires_at = NULL, finished_at = now(), updated_at = now()
     WHERE kind = 'VERIFY_OPERATION' AND state = 'QUEUED' AND payload->>'target_job_id' = $1 RETURNING job_id, operation_id`,
    [targetJobId, reason],
  );
  for (const c of checks) {
    await tx.query("UPDATE business_operations SET state = 'CANCELLED', updated_at = now() WHERE operation_id = $1 AND state = 'PENDING'", [c.operation_id]);
  }
  return checks.map((c) => c.job_id);
}

/** The audit action and the waiting check's failure_reason when an inbox read settles an UNKNOWN reply (#374). */
export const REPLY_SETTLED_BY_READ_AUDIT_ACTION = 'RECONCILED_PRESENT_BY_READ';
export const CHECK_SETTLED_BY_READ_REASON = 'TARGET_SETTLED_BY_READ';
/** unknown_watch_cards.resolved_by when a read closed the card (no person did). */
const SETTLED_BY_READ = 'inbox_read';

/**
 * #374 (live 2026-12-08 21:33Z): the box pressed Enter on two replies and could not see either in the chat afterwards,
 * so both ended UNKNOWN; the account's next inbox read showed each as our newest message. A reply the box could not
 * confirm is settled by a read of its own chat (the lead's thread, on the account the read came from) that holds the
 * buyer message it answers and, after it, one of our messages with exactly the reply's text: the job becomes VERIFIED
 * and its operation DONE, as a check that found it would (RECONCILED_PRESENT). Anything less leaves it UNKNOWN: other
 * text, the text only before that buyer message, or a read without that buyer message. A check still waiting for the
 * box is cancelled (it would only read the chat again) and the reply's open card is closed. Called inside the read's
 * transaction with the read's messages in chat order. Returns the settled job ids.
 */
export async function settleUnknownRepliesFromRead(
  tx: Db,
  cloud: Cloud,
  device: DevicePrincipal,
  account: Row,
  lead: Row,
  messages: readonly { external_message_id: string; direction: string; body: string }[],
): Promise<string[]> {
  const unknown = await tx.query(
    `SELECT * FROM jobs WHERE tenant_id = $1 AND account_id = $2 AND kind = 'SEND_REPLY' AND state = 'UNKNOWN' AND payload->>'lead_id' = $3
     ORDER BY created_at, job_id FOR UPDATE`,
    [account['tenant_id'], account['account_id'], lead['lead_id']],
  );
  const settled: string[] = [];
  for (const job of unknown) {
    const payload = job['payload'] as { in_reply_to_external_message_id?: unknown; text?: unknown; external_thread_id?: unknown };
    if (payload.external_thread_id !== lead['external_thread_id'] || typeof payload.text !== 'string' || payload.text === '') continue;
    const asked = messages.findIndex((m) => m.direction === 'IN' && m.external_message_id === payload.in_reply_to_external_message_id);
    if (asked < 0) continue;
    const sent = messages.slice(asked + 1).find((m) => m.direction === 'OUT' && m.body === payload.text);
    if (!sent) continue;
    const operation = await tx.one("UPDATE business_operations SET state = 'DONE', updated_at = now() WHERE operation_id = $1 AND state = 'IN_DOUBT' RETURNING operation_id", [
      job['operation_id'],
    ]);
    if (!operation) continue;
    const result = { external_message_id: sent.external_message_id, reconciled_by: SETTLED_BY_READ };
    await tx.query(
      `UPDATE jobs SET state = 'VERIFIED', result = $2::jsonb, failure_reason = NULL, lease_expires_at = NULL, finished_at = now(), updated_at = now()
       WHERE job_id = $1`,
      [job['job_id'], JSON.stringify(result)],
    );
    await applyVerifiedEffects(tx, cloud, job, result);
    const checks = await cancelWaitingChecks(tx, job['job_id'], CHECK_SETTLED_BY_READ_REASON);
    await tx.query("UPDATE unknown_watch_cards SET state = 'KEPT_GOING', resolved_at = now(), resolved_by = $2 WHERE job_id = $1 AND state = 'OPEN'", [
      job['job_id'],
      SETTLED_BY_READ,
    ]);
    await audit(tx, {
      tenantId: job['tenant_id'],
      actorType: 'device',
      actorId: device.deviceId,
      action: REPLY_SETTLED_BY_READ_AUDIT_ACTION,
      target: job['job_id'],
      data: {
        job_id: job['job_id'],
        operation_id: job['operation_id'],
        lead_id: lead['lead_id'],
        external_message_id: sent.external_message_id,
        cancelled_checks: checks,
      },
    });
    settled.push(job['job_id']);
  }
  return settled;
}

/**
 * D62: a create whose own attempt ended STORE_PUBLISHED_LISTING_ID_UNAVAILABLE clicked Publish and then saw exactly one
 * card with its year, make, model and price on the account's own selling page (two are refused as ambiguous). When
 * the look-again finds that listing with every seen field equal and only the vehicle's identity unproven (diffs is
 * exactly ['not_identified']: the Store's description carries no VIN or stock number), the listing is this job's.
 */
function publishedOnlyCard(target: Row, result: Record<string, unknown>): boolean {
  if (target['kind'] !== 'CREATE_LISTING' || result['present'] !== true) return false;
  const diffs = result['diffs'];
  if (!Array.isArray(diffs) || diffs.length !== 1 || diffs[0] !== 'not_identified') return false;
  const own = (target['result'] as Record<string, unknown> | null)?.['action_error'];
  if (typeof own !== 'string' || !own.endsWith('STORE_PUBLISHED_LISTING_ID_UNAVAILABLE')) return false;
  const id = (result['target_result'] as Record<string, unknown> | undefined)?.['external_listing_id'];
  return typeof id === 'string' && /^\d{5,30}$/.test(id);
}

async function resolveReconciliation(tx: Db, cloud: Cloud, verifyJob: Row, result: Record<string, unknown>): Promise<void> {
  const target = await tx.one('SELECT * FROM jobs WHERE job_id = $1 FOR UPDATE', [verifyJob['payload'].target_job_id]);
  if (!target || target['state'] !== 'UNKNOWN') return; // already resolved some other way
  const base = { tenantId: target['tenant_id'], actorType: 'device', actorId: verifyJob['device_id'], target: target['job_id'] };
  if ((result['present'] === true && result['matches'] === true) || publishedOnlyCard(target, result)) {
    const reported = (result['target_result'] as Record<string, unknown> | undefined) ?? {};
    const targetResult = isPhase1Kind(target['kind']) ? phase1Result(target['kind'], reported) : reported;
    await tx.query(
      `UPDATE jobs SET state = 'VERIFIED', result = $2::jsonb, failure_reason = NULL, finished_at = now(), updated_at = now() WHERE job_id = $1`,
      [target['job_id'], JSON.stringify({ ...targetResult, reconciled_by: verifyJob['job_id'] })],
    );
    await setOperationState(tx, target['operation_id'], 'DONE');
    await applyVerifiedEffects(tx, cloud, target, targetResult);
    await audit(tx, { ...base, action: 'RECONCILED_PRESENT', ...(result['matches'] === true ? {} : { data: { identity: 'only_card_after_own_publish' } }) });
  } else if (result['present'] === false && result['absence_definitive'] === true) {
    await lockWorkDevice(tx, target['device_id']); // the fresh job goes where the target was: refused if revoked
    await tx.query(
      `UPDATE jobs SET state = 'FAILED', failure_reason = 'NOT_PRESENT_AFTER_RECONCILE', finished_at = now(), updated_at = now() WHERE job_id = $1`,
      [target['job_id']],
    );
    await setOperationState(tx, target['operation_id'], 'PENDING');
    const operation = (await tx.one('SELECT * FROM business_operations WHERE operation_id = $1', [target['operation_id']]))!;
    await insertJob(tx, operation, target['device_id'], target['priority']);
    if (target['kind'] === 'CREATE_LISTING') {
      await tx.query("UPDATE listings SET status = 'PENDING_CREATE', updated_at = now() WHERE listing_id = $1", [target['payload'].listing.listing_id]);
    }
    await audit(tx, { ...base, action: 'RECONCILED_ABSENT_REQUEUED' });
  } else {
    // A Phase 1 verification's report may describe the page (seller, group admins): only its verdict is audited.
    const data = isPhase1Kind(target['kind']) ? { present: result['present'] ?? null, matches: result['matches'] ?? null } : result;
    await audit(tx, { ...base, action: 'RECONCILE_INCONCLUSIVE', data });
  }
}

/**
 * Lease reaper, run periodically. A quiet CLAIMED job provably sent nothing (begin-send was never acknowledged), so it
 * goes back to the queue. A quiet SENDING job might have had its effect, so it becomes UNKNOWN.
 */
export async function reapExpiredLeases(cloud: Cloud): Promise<{ requeued: number; failed: number; unknown: number }> {
  return cloud.db.tx(async (tx) => {
    const failed = await tx.query(
      `UPDATE jobs SET state = 'FAILED', failure_reason = 'LEASE_EXPIRED_BEFORE_SEND', not_sent_retries = not_sent_retries + 1,
         lease_expires_at = NULL, finished_at = now(), updated_at = now()
       WHERE state = 'CLAIMED' AND lease_expires_at < now() AND not_sent_retries + 1 > $1 RETURNING operation_id`,
      [cloud.config.maxNotSentRetries],
    );
    for (const row of failed) await setOperationState(tx, row['operation_id'], 'FAILED');
    const requeued = await tx.query(
      `UPDATE jobs SET state = 'QUEUED', failure_reason = 'LEASE_EXPIRED_BEFORE_SEND', not_sent_retries = not_sent_retries + 1,
         lease_expires_at = NULL, updated_at = now()
       WHERE state = 'CLAIMED' AND lease_expires_at < now() RETURNING job_id`,
    );
    const unknown = await tx.query(
      `UPDATE jobs SET state = 'UNKNOWN', failure_reason = 'LEASE_EXPIRED_DURING_SEND', lease_expires_at = NULL, updated_at = now()
       WHERE state = 'SENDING' AND lease_expires_at < now() RETURNING *`,
    );
    for (const job of unknown) await markInDoubt(tx, job);
    return { requeued: requeued.length, failed: failed.length, unknown: unknown.length };
  });
}

export async function listJobs(cloud: Cloud, staff: StaffPrincipal, filter: { state?: string; accountId?: string } = {}): Promise<Row[]> {
  return cloud.db.query(
    `SELECT job_id, operation_id, kind, state, account_id, device_id, attempt_no, not_sent_retries, failure_reason, result, created_at, updated_at, finished_at
     FROM jobs WHERE ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR state = $2) AND ($3::text IS NULL OR account_id = $3)
     ORDER BY created_at, job_id`,
    [staff.role === 'platform_admin' ? null : staff.tenantId, filter.state ?? null, filter.accountId ?? null],
  );
}

export async function getJob(cloud: Cloud, staff: StaffPrincipal, jobId: string): Promise<Row> {
  const job = await cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]);
  if (!job) throw notFound('NO_SUCH_JOB');
  assertTenantAccess(staff, job['tenant_id']);
  const events = await cloud.db.query('SELECT attempt_no, seq, event_type, data, occurred_at FROM job_events WHERE job_id = $1 ORDER BY attempt_no, seq', [jobId]);
  const history = await cloud.db.query("SELECT action, actor_type, actor_id, data, at FROM audit_events WHERE target = $1 ORDER BY at", [jobId]);
  return { ...job, events, history };
}
