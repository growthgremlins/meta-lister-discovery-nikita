import { canonicalJson, sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { activePause } from './controls.js';
import type { OperationInput } from './jobs.js';
import { facebookPostingOn } from './facebook-posting.js';
import { isPhase1Kind } from '../../shared/protocol.js';
import { admitUnattendedWork, assertListingAssigned, type PilotRequest, type SystemPilot } from './pilot-policy.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

/*
 * The Facebook pilot gate (task pil-3, owner instruction 2026-11-16). One rule for every path that queues work:
 *  - testmarket (the controlled test app) is open as before: nothing here changes its behaviour;
 *  - any other platform gets work only when the account is the ONE pilot account named by
 *    META_LISTER_PILOT_FACEBOOK_ACCOUNT, its platform is facebook_marketplace, it is READY, and a staff member asks.
 *    The system principal (listing planner, inbox scheduler) and auto-reply never do;
 *  - on the pilot account, each listing create, update or retire and each reply also needs a single-use owner approval
 *    for the exact payload's sha256 (consumePilotApproval), consumed in the transaction that creates the job.
 *  - D49: the warm-up Phase 1 kinds SAVE_LISTING and JOIN_GROUP need the posting switch on too, and are queued only by
 *    the system principal through the unattended policy (never with an approval; staff get PILOT_APPROVAL_REQUIRED).
 * Without the setting no Facebook account gets any work from anyone; sign-in and the session check are not jobs and
 * are not affected. Results are testmarket only until O01/O02 open: this gate does not open them.
 *
 * Task pil-4a (D40) widens this without weakening it: META_LISTER_PILOT_FACEBOOK_ACCOUNTS names 1 to 4 pilot accounts
 * (instead of the single setting, never both), and a CREATE_LISTING then also needs the vehicle assigned to that
 * account. The system principal gets work on a pilot account only through the unattended policy (pilot-policy.ts):
 * META_LISTER_PILOT_UNATTENDED=enabled, the account's policy UNATTENDED with an acceptance_ref, and within its limits.
 * Task pil-4f: up to 4 pilot accounts, and META_LISTER_PILOT_AUTO_ASSIGN=enabled (opt-in, with the unattended setting)
 * lets the listing planner assign a vehicle nobody assigned to one eligible UNATTENDED account itself.
 *
 * D47 (task pil-db-facebook-posting-switch): the pilot list is no longer a cloud setting. An account is a pilot account
 * while its Facebook posting switch is on (facebook-posting.ts, migration 0030), switched by a platform_admin in the
 * dashboard, audited, with no cap. The cloud refuses to start while either old setting is still set
 * (retiredPilotSettingsProblem). Everything else above stays: the approvals, the unattended policy, the assignments.
 */

/** Platforms that get work without the pilot gate. Live Marketplace is an unverified external gate (O01/O02). */
export const OPEN_PLATFORMS: ReadonlySet<string> = new Set(['testmarket']);

export const PILOT_FACEBOOK_ACCOUNT_SETTING = 'META_LISTER_PILOT_FACEBOOK_ACCOUNT';
export const PILOT_PLATFORM = 'facebook_marketplace';

/** The kinds that change something on Facebook: each one needs an owner approval of its exact payload. */
export const APPROVAL_KINDS = ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export const isApprovalKind = (kind: string): kind is ApprovalKind => (APPROVAL_KINDS as readonly string[]).includes(kind);

export const MAX_APPROVAL_MINUTES = 60;
export const DEFAULT_APPROVAL_MINUTES = 30;

export const PILOT_FACEBOOK_ACCOUNTS_SETTING = 'META_LISTER_PILOT_FACEBOOK_ACCOUNTS';

/**
 * D47: the old pilot list settings are retired. If either is set to a value, the cloud refuses to start with this one
 * line, so nobody believes a list in cloud.env still decides anything. The line never shows the value. An empty value
 * names no account and is let through.
 */
export function retiredPilotSettingsProblem(env: Record<string, string | undefined>): string | null {
  const set = [PILOT_FACEBOOK_ACCOUNT_SETTING, PILOT_FACEBOOK_ACCOUNTS_SETTING].filter((name) => (env[name]?.trim() ?? '') !== '');
  if (set.length === 0) return null;
  return `${set.join(' and ')}: Facebook posting is now switched on per account in the dashboard (D47); remove the setting from cloud.env`;
}

export const PILOT_UNATTENDED_SETTING = 'META_LISTER_PILOT_UNATTENDED';
export const PILOT_AUTO_ASSIGN_SETTING = 'META_LISTER_PILOT_AUTO_ASSIGN';

/** META_LISTER_PILOT_UNATTENDED: 'enabled' turns the unattended policy on; absent, empty or 'disabled' leaves it off. */
export function parsePilotUnattendedSetting(raw: string | undefined): { enabled: boolean } | { problem: string } {
  const value = raw?.trim() ?? '';
  if (value === '' || value === 'disabled') return { enabled: false };
  if (value === 'enabled') return { enabled: true };
  return { problem: `${PILOT_UNATTENDED_SETTING} must be enabled or disabled` };
}

/**
 * META_LISTER_PILOT_AUTO_ASSIGN (pil-4f): 'enabled' lets the listing planner assign an unassigned vehicle to an eligible
 * UNATTENDED pilot account; it acts only with META_LISTER_PILOT_UNATTENDED=enabled too. Absent, empty or 'disabled'
 * leaves it off (the default): only staff assign vehicles, exactly as before.
 */
export function parsePilotAutoAssignSetting(raw: string | undefined): { enabled: boolean } | { problem: string } {
  const value = raw?.trim() ?? '';
  if (value === '' || value === 'disabled') return { enabled: false };
  if (value === 'enabled') return { enabled: true };
  return { problem: `${PILOT_AUTO_ASSIGN_SETTING} must be enabled or disabled` };
}

/**
 * pil-5a: lets a Facebook pilot account's automatic reply be the ai-5 model draft instead of the deterministic template.
 * Absent (or empty, or disabled): off, and the pilot reply is the template exactly as before. The model path also needs
 * META_LISTER_REPLY_PROVIDER=model (the conversation runtime), the dealership's ACTIVE assistant configuration (D38),
 * and the account's unattended policy in effect for SEND_REPLY; see inbox.ts. SIMULATED, testmarket only until D40.
 */
export const PILOT_MODEL_REPLY_SETTING = 'META_LISTER_PILOT_MODEL_REPLY';

/** Reads META_LISTER_PILOT_MODEL_REPLY: exactly 'enabled' turns it on; anything else but ''/'disabled' is a problem (no value shown). */
export function parsePilotModelReplySetting(raw: string | undefined): { enabled: boolean } | { problem: string } {
  const value = raw?.trim() ?? '';
  if (value === '' || value === 'disabled') return { enabled: false };
  if (value === 'enabled') return { enabled: true };
  return { problem: `${PILOT_MODEL_REPLY_SETTING} must be enabled or disabled` };
}

/** Whether the setting is on in this environment. A bad value counts as off (the template reply stays). */
export function pilotModelReplyEnabled(env: Record<string, string | undefined>): boolean {
  const parsed = parsePilotModelReplySetting(env[PILOT_MODEL_REPLY_SETTING]);
  return 'enabled' in parsed && parsed.enabled;
}

/**
 * Who asks for work: staff carries the pilot accounts it may reach; the system principal opens a gated platform only
 * with a SystemPilot (the unattended policy), and only when the cloud runs with META_LISTER_PILOT_UNATTENDED=enabled.
 */
export type GateRequester = { kind: 'system'; pilot?: SystemPilot } | { kind: 'staff'; pilotAccountIds: readonly string[] };

/** Staff asking for work on `account`: it is a pilot account while its Facebook posting switch is on (D47), read now. */
export const staffRequester = async (db: Db, account: Row): Promise<GateRequester> => ({
  kind: 'staff',
  pilotAccountIds: (await facebookPostingOn(db, account['account_id'])) ? [account['account_id']] : [],
});

/**
 * The rule. 'open' for testmarket (callers keep their own READY checks as before); 'pilot' for a pilot account that is
 * READY, asked for by staff, or by the system principal while the unattended setting is on (the policy row and the
 * limits are checked when the job is made, consumePilotApproval); otherwise 409 PLATFORM_NOT_OPEN. A paused account
 * (NEEDS_ATTENTION or DISABLED) is not READY, so it gets no new work in either mode.
 */
export function gateWork(account: Row, who: GateRequester): 'open' | 'pilot' {
  if (OPEN_PLATFORMS.has(account['platform'])) return 'open';
  const listed = who.kind === 'staff' ? who.pilotAccountIds : who.pilot?.unattended === true ? who.pilot.accountIds : [];
  if (account['platform'] === PILOT_PLATFORM && listed.includes(account['account_id']) && account['status'] === 'READY') return 'pilot';
  throw new HttpError(409, 'PLATFORM_NOT_OPEN');
}

/**
 * Called by the request cores after requestOperation, in the same transaction. For an open platform, or when no job
 * was created (an idempotent re-request returns the existing job), it does nothing. Otherwise it consumes one unused,
 * unexpired approval for this account, kind and payload hash, binding it to the new job, or refuses with 409
 * PILOT_APPROVAL_REQUIRED, which rolls the whole request back. The UPDATE's own WHERE re-checks used_job_id after a
 * concurrent consumer's commit, and used_job_id is UNIQUE, so an approval is used at most once.
 *
 * pil-4c: while the account's dealership or the platform is paused (ops-3 controls, read here, never changed), a new
 * pilot job is refused with 409 WORK_PAUSED before any approval is looked at, in both modes, so the owner's approval
 * stays unused for after the resume. claimJob still holds what was queued before the pause (the second line).
 */
export async function consumePilotApproval(
  tx: Db,
  account: Row,
  result: { created: boolean; operation: Row; job: Row },
  request?: PilotRequest,
): Promise<void> {
  if (OPEN_PLATFORMS.has(account['platform']) || !result.created) return;
  const kind = String(result.job['kind']);
  // D49: the warm-up Phase 1 kinds (SAVE_LISTING, JOIN_GROUP) also need the posting switch, and only the system
  // principal through the unattended policy queues them: no owner approval exists for them.
  const phase1 = isPhase1Kind(kind);
  if (!isApprovalKind(kind) && !phase1) return; // reads (inbox sync, verify) need no approval
  // D47: the switch is read again in the transaction that makes the job, so a switch turned off between the request's
  // gate and here still stops it (claimJob holds anything that slips past a concurrent change).
  if (!(await facebookPostingOn(tx, account['account_id']))) throw new HttpError(409, 'PLATFORM_NOT_OPEN');
  if ((await activePause(tx, account['tenant_id'], account['dealership_id'])) !== null) throw new HttpError(409, 'WORK_PAUSED');
  // pil-4a: the system principal is let through only by the unattended policy, never with an approval.
  if (request?.requester === 'system') return admitUnattendedWork(tx, account, result, request.now());
  if (phase1) throw new HttpError(409, 'PILOT_APPROVAL_REQUIRED');
  if (request?.assignmentsRequired && kind === 'CREATE_LISTING') await assertListingAssigned(tx, account, result.operation);
  const used = await tx.one(
    `UPDATE pilot_approvals SET used_job_id = $4, used_at = now()
     WHERE approval_id = (
       SELECT approval_id FROM pilot_approvals
       WHERE account_id = $1 AND kind = $2 AND payload_sha256 = $3 AND used_job_id IS NULL AND expires_at > now()
       ORDER BY approved_at, approval_id LIMIT 1
     ) AND used_job_id IS NULL AND expires_at > now()
     RETURNING approval_id`,
    [account['account_id'], kind, result.operation['payload_hash'], result.job['job_id']],
  );
  if (!used) throw new HttpError(409, 'PILOT_APPROVAL_REQUIRED');
  await audit(tx, {
    tenantId: account['tenant_id'],
    actorType: 'system',
    actorId: 'pilot-gate',
    action: 'PILOT_APPROVAL_USED',
    target: used['approval_id'],
    data: { account_id: account['account_id'], kind, payload_sha256: result.operation['payload_hash'], job_id: result.job['job_id'] },
  });
}

/**
 * Preview and approve are for tenant admins (and platform admins) only, and only for a pilot account: an operator
 * gets 403 ADMIN_ONLY, a testmarket account 409 NOT_THE_PILOT_ACCOUNT (it needs no approval), anything else the gate's
 * 409 PLATFORM_NOT_OPEN. The caller has already checked tenant access.
 */
export async function assertPilotAdmin(db: Db, staff: StaffPrincipal, account: Row): Promise<void> {
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  if (gateWork(account, await staffRequester(db, account)) !== 'pilot') throw new HttpError(409, 'NOT_THE_PILOT_ACCOUNT');
}

/** What pilot-preview shows: the exact job payload, its canonical JSON (what is hashed) and the sha256 to approve. */
export interface PilotPreview {
  kind: ApprovalKind;
  account_id: string;
  operation_key: string;
  payload: unknown;
  canonical_payload: string;
  payload_sha256: string;
}

/**
 * Turns a prepared operation input into its preview and audits that it was shown (kind, account, key and hash; never
 * the payload, which for a reply holds message text). No operation or job is created.
 */
export async function pilotPreview(tx: Db, staff: StaffPrincipal, input: OperationInput): Promise<PilotPreview> {
  if (!isApprovalKind(input.kind)) throw new HttpError(400, 'BAD_APPROVAL_KIND');
  const canonical = canonicalJson(input.payload);
  const preview: PilotPreview = {
    kind: input.kind,
    account_id: input.accountId,
    operation_key: input.operationKey,
    payload: input.payload,
    canonical_payload: canonical,
    payload_sha256: sha256Hex(canonical),
  };
  await audit(tx, {
    tenantId: input.tenantId,
    actorType: 'staff',
    actorId: staff.userId,
    action: 'PILOT_PREVIEWED',
    target: input.accountId,
    data: { kind: preview.kind, operation_key: preview.operation_key, payload_sha256: preview.payload_sha256 },
  });
  return preview;
}

/** Records the owner's approval of one exact payload (by its sha256) for one kind on the pilot account. */
export async function approvePilotWork(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { accountId: string; kind: string; payloadSha256: string; minutes?: number },
): Promise<{ approval_id: string; account_id: string; kind: ApprovalKind; payload_sha256: string; approved_at: string; expires_at: string }> {
  if (!isApprovalKind(input.kind)) throw new HttpError(400, 'BAD_APPROVAL_KIND');
  if (!/^[0-9a-f]{64}$/.test(input.payloadSha256)) throw new HttpError(400, 'BAD_PAYLOAD_SHA256');
  const minutes = input.minutes ?? DEFAULT_APPROVAL_MINUTES;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_APPROVAL_MINUTES) throw new HttpError(400, 'BAD_APPROVAL_MINUTES');
  const kind = input.kind;
  return cloud.db.tx(async (tx) => {
    const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR KEY SHARE', [input.accountId]);
    if (!account) throw notFound('NO_SUCH_ACCOUNT');
    assertTenantAccess(staff, account['tenant_id']);
    await assertPilotAdmin(tx, staff, account);
    const row = await recordPilotApproval(tx, staff, account, kind, input.payloadSha256, minutes);
    return {
      approval_id: row['approval_id'],
      account_id: row['account_id'],
      kind,
      payload_sha256: row['payload_sha256'],
      approved_at: iso(row['approved_at']),
      expires_at: iso(row['expires_at']),
    };
  });
}

/**
 * The approval row and its PILOT_APPROVAL_RECORDED audit entry, in the caller's transaction. The caller has checked the
 * kind, the hash, the minutes, tenant access and that `staff` is an admin of this pilot account (approvePilotWork; the
 * Replies page's Send, dsh-reply-review, which records and consumes it in one transaction).
 */
export async function recordPilotApproval(tx: Db, staff: StaffPrincipal, account: Row, kind: ApprovalKind, payloadSha256: string, minutes: number): Promise<Row> {
  const row = (await tx.one(
    `INSERT INTO pilot_approvals (approval_id, tenant_id, dealership_id, account_id, kind, payload_sha256, approved_by_actor, approved_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now() + make_interval(mins => $8)) RETURNING *`,
    [newId('pap'), account['tenant_id'], account['dealership_id'], account['account_id'], kind, payloadSha256, staff.userId, minutes],
  ))!;
  await audit(tx, {
    tenantId: account['tenant_id'],
    actorType: 'staff',
    actorId: staff.userId,
    action: 'PILOT_APPROVAL_RECORDED',
    target: row['approval_id'],
    data: { account_id: account['account_id'], kind, payload_sha256: payloadSha256, expires_at: iso(row['expires_at']) },
  });
  return row;
}
