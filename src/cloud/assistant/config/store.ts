// The assistant configuration store (task ai-4-assistant-config-versions): create a draft, list, show, diff, activate
// and roll back, each scoped and audited. See docs/specs/ASSISTANT_CONFIG.md.
//
// Who may do what: every staff member reads the GLOBAL versions; only a platform admin (Dreidas) writes them. A
// dealership's overrides are read by its tenant's staff and written by its tenant admins (and platform admins); any
// other tenant gets 404. Activation and rollback need a review note; activating a version imported from a training
// export also needs the approver's name (D38: Trainer D approves the production sales instructions). Every change is
// audited with ids, hashes, the note and the approver, never the instructions, examples or settings values.
// Training lineage (task ai-4b): a draft based on a training-imported version, or with the same content as an
// unapproved one of its scope, is itself labelled TRAINING_IMPORT, so a hand-made copy or edit needs the approver too.
// No HTTP call happens here at all.
import type { Cloud, StaffPrincipal } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { assertTenantAccess, audit, iso, notFound } from '../../services/util.js';
import { canonicalJson, sha256Hex } from '../../../shared/crypto.js';
import { HttpError } from '../../../shared/http.js';
import { newId } from '../../../shared/ids.js';
import { diffContent, type ConfigDiff } from './diff.js';
import { CONFIG_LIMITS, GlobalContentSchema, OverrideContentSchema, type ConfigContent, type StoredContent } from './schema.js';

export type ConfigScope = 'GLOBAL' | 'DEALERSHIP';
export type ConfigState = 'DRAFT' | 'ACTIVE' | 'RETIRED';
export type ConfigSource = 'MANUAL' | 'TRAINING_IMPORT';

export interface ConfigHistoryEntry {
  action: 'ACTIVATE' | 'ROLLBACK';
  version_id: string | null;
  replaced_version_id: string | null;
  actor_id: string;
  approved_by: string | null;
  review_note: string;
  at: string;
}

export interface ConfigVersionView {
  version_id: string;
  scope: ConfigScope;
  tenant_id: string | null;
  dealership_id: string | null;
  version_number: number;
  state: ConfigState;
  source: ConfigSource;
  source_ref: string | null;
  based_on_version_id: string | null;
  previous_active_id: string | null;
  /** The approver named at this version's latest activation (always set once a training-imported version left DRAFT). */
  approved_by: string | null;
  content_sha256: string;
  created_by: string;
  created_at: string;
  activated_at: string | null;
  retired_at: string | null;
  content: StoredContent;
}

/** Hash of a version's content (canonical JSON), the same for equal content whatever the key order. */
export const contentSha256 = (content: StoredContent): string => sha256Hex(canonicalJson(content));

export function versionView(r: Row): ConfigVersionView {
  return {
    version_id: r['version_id'],
    scope: r['scope'],
    tenant_id: r['tenant_id'] ?? null,
    dealership_id: r['dealership_id'] ?? null,
    version_number: Number(r['version_number']),
    state: r['state'],
    source: r['source'],
    source_ref: r['source_ref'] ?? null,
    based_on_version_id: r['based_on_version_id'] ?? null,
    previous_active_id: r['previous_active_id'] ?? null,
    approved_by: r['approved_by'] ?? null,
    content_sha256: r['content_sha256'],
    created_by: r['created_by'],
    created_at: iso(r['created_at']),
    activated_at: r['activated_at'] ? iso(r['activated_at']) : null,
    retired_at: r['retired_at'] ? iso(r['retired_at']) : null,
    content: { instructions: r['instructions'], settings: r['settings'], exampleSets: r['example_sets'], replays: r['replays'] },
  };
}

const isAdmin = (staff: StaffPrincipal) => staff.role === 'platform_admin' || staff.role === 'tenant_admin';

/** Write access to a scope; 404 first for another tenant, then 403 for a role that may only read. */
function assertWrite(staff: StaffPrincipal, scope: { tenantId: string | null }): void {
  if (scope.tenantId === null) {
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY', 'Only Dreidas platform admins change the global configuration.');
    return;
  }
  assertTenantAccess(staff, scope.tenantId);
  if (!isAdmin(staff)) throw new HttpError(403, 'ADMIN_ONLY', 'Only an admin changes the assistant configuration.');
}

interface Scope {
  scope: ConfigScope;
  scopeKey: string;
  tenantId: string | null;
  dealershipId: string | null;
}

/** The scope of a dealership id (null = GLOBAL), checked for the caller's tenant (404 otherwise). */
async function scopeOf(db: Db, staff: StaffPrincipal, dealershipId: string | null | undefined): Promise<Scope> {
  if (dealershipId === null || dealershipId === undefined) return { scope: 'GLOBAL', scopeKey: 'GLOBAL', tenantId: null, dealershipId: null };
  const d = await db.one('SELECT dealership_id, tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!d) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, d['tenant_id']);
  return { scope: 'DEALERSHIP', scopeKey: d['dealership_id'], tenantId: d['tenant_id'], dealershipId: d['dealership_id'] };
}

async function loadVersion(db: Db, staff: StaffPrincipal, versionId: string, lock = false): Promise<Row> {
  const row = await db.one(`SELECT * FROM assistant_config_versions WHERE version_id = $1${lock ? ' FOR UPDATE' : ''}`, [versionId]);
  if (!row) throw notFound('NO_SUCH_VERSION');
  if (row['tenant_id'] !== null) assertTenantAccess(staff, row['tenant_id']);
  return row;
}

/** Serializes version numbering, activation and rollback of one scope (both PGlite and Postgres). */
const lockScope = (tx: Db, scopeKey: string) => tx.query('SELECT pg_advisory_xact_lock(7314024, hashtext($1))', [scopeKey]);

function invalid(error: { issues: { path: (string | number)[]; message: string }[] }): HttpError {
  const first = error.issues[0];
  return new HttpError(400, 'INVALID_INPUT', first ? `${first.path.join('.') || 'content'}: ${first.message}` : 'invalid content');
}

/** Checks content for its scope and fills the defaults. Refuses unknown keys, a secret-like credential name and limits beyond the contract. */
export function parseContent(scope: ConfigScope, content: unknown): StoredContent {
  if (scope === 'GLOBAL') {
    const r = GlobalContentSchema.safeParse(content);
    if (!r.success) throw invalid(r.error);
    return r.data;
  }
  const r = OverrideContentSchema.safeParse(content);
  if (!r.success) throw invalid(r.error);
  return r.data;
}

const reviewText = (value: string | undefined, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export async function createConfigDraft(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { dealershipId?: string | null; source?: ConfigSource; sourceRef?: string; basedOnVersionId?: string; content: ConfigContent },
): Promise<ConfigVersionView> {
  const scope = await scopeOf(cloud.db, staff, input.dealershipId);
  assertWrite(staff, scope);
  const requestedSource: ConfigSource = input.source ?? 'MANUAL';
  if (requestedSource !== 'MANUAL' && requestedSource !== 'TRAINING_IMPORT') throw new HttpError(400, 'INVALID_INPUT', 'source must be MANUAL or TRAINING_IMPORT');
  const requestedRef = input.sourceRef?.trim() || null;
  if (requestedSource === 'TRAINING_IMPORT' && !requestedRef) throw new HttpError(400, 'INVALID_INPUT', 'source_ref: name the reviewed training export this version came from');
  if (requestedRef && requestedRef.length > 200) throw new HttpError(400, 'INVALID_INPUT', 'source_ref: at most 200 characters');
  const content = parseContent(scope.scope, input.content);
  if (Buffer.byteLength(canonicalJson(content)) > CONFIG_LIMITS.maxBodyBytes) throw new HttpError(400, 'INVALID_INPUT', 'content: too large');
  const sha = contentSha256(content);
  return cloud.db.tx(async (tx) => {
    await lockScope(tx, scope.scopeKey);
    let base: Row | undefined;
    if (input.basedOnVersionId) {
      // Same scope_key, not only the same kind: an override is based on an earlier override of this same dealership
      // (so never on another dealership's or another tenant's row, even for a platform admin), a global on a global.
      base = await loadVersion(tx, staff, input.basedOnVersionId);
      if (base['scope_key'] !== scope.scopeKey) {
        throw new HttpError(400, 'INVALID_INPUT', 'based_on_version_id: a version of the same scope (the global configuration, or this same dealership)');
      }
    }
    const lineage = requestedSource === 'MANUAL' ? await trainingLineage(tx, scope.scopeKey, base, sha) : null;
    const source: ConfigSource = lineage ? 'TRAINING_IMPORT' : requestedSource;
    const sourceRef = requestedRef ?? lineage?.sourceRef ?? null;
    const next = await tx.one<{ n: number }>('SELECT coalesce(max(version_number), 0) + 1 AS n FROM assistant_config_versions WHERE scope_key = $1', [scope.scopeKey]);
    const row = (await tx.one(
      `INSERT INTO assistant_config_versions (version_id, scope, scope_key, tenant_id, dealership_id, version_number, state, source, source_ref,
         based_on_version_id, instructions, settings, example_sets, replays, content_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15) RETURNING *`,
      [
        newId('acv'), scope.scope, scope.scopeKey, scope.tenantId, scope.dealershipId, Number(next!.n), source, sourceRef,
        input.basedOnVersionId ?? null, content.instructions, JSON.stringify(content.settings), JSON.stringify(content.exampleSets),
        JSON.stringify(content.replays), sha, staff.userId,
      ],
    ))!;
    await audit(tx, {
      tenantId: scope.tenantId,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ASSISTANT_CONFIG_DRAFT_CREATED',
      target: row['version_id'],
      data: {
        scope: scope.scope,
        dealership_id: scope.dealershipId,
        version_number: Number(row['version_number']),
        source,
        requested_source: requestedSource,
        source_ref: sourceRef,
        based_on_version_id: input.basedOnVersionId ?? null,
        training_lineage: lineage ? { version_id: lineage.versionId, reason: lineage.reason } : null,
        content_sha256: sha,
        counts: { instructions_chars: content.instructions.length, example_sets: content.exampleSets.length, replays: content.replays.length },
      },
    });
    return versionView(row);
  });
}

interface TrainingLineage {
  versionId: string;
  sourceRef: string;
  reason: 'BASED_ON' | 'SAME_CONTENT';
}

/**
 * The training-imported version a MANUAL draft derives from, if any: its base when that is TRAINING_IMPORT (an edit of
 * an edit stays training-derived, because the label passes down), otherwise an unapproved TRAINING_IMPORT version of
 * the same scope with exactly the same content. Content equal to an already approved training version is not
 * relabelled: Trainer D approved that content. Only versions that exist when the draft is created are compared.
 */
async function trainingLineage(tx: Db, scopeKey: string, base: Row | undefined, sha: string): Promise<TrainingLineage | null> {
  if (base && base['source'] === 'TRAINING_IMPORT') return { versionId: base['version_id'], sourceRef: base['source_ref'], reason: 'BASED_ON' };
  const same = await tx.one(
    `SELECT version_id, source_ref FROM assistant_config_versions
     WHERE scope_key = $1 AND source = 'TRAINING_IMPORT' AND content_sha256 = $2 AND length(btrim(coalesce(approved_by, ''))) = 0
     ORDER BY version_number DESC LIMIT 1`,
    [scopeKey, sha],
  );
  return same ? { versionId: same['version_id'], sourceRef: same['source_ref'], reason: 'SAME_CONTENT' } : null;
}

export async function listConfigVersions(cloud: Cloud, staff: StaffPrincipal, input: { dealershipId?: string | null }): Promise<Omit<ConfigVersionView, 'content'>[]> {
  const scope = await scopeOf(cloud.db, staff, input.dealershipId);
  const rows = await cloud.db.query('SELECT * FROM assistant_config_versions WHERE scope_key = $1 ORDER BY version_number DESC', [scope.scopeKey]);
  return rows.map((r) => {
    const { content: _content, ...rest } = versionView(r);
    return rest;
  });
}

async function historyOf(db: Db, versionId: string): Promise<ConfigHistoryEntry[]> {
  const rows = await db.query(
    `SELECT * FROM assistant_config_events WHERE version_id = $1 OR replaced_version_id = $1 ORDER BY created_at, event_id`,
    [versionId],
  );
  return rows.map((e) => ({
    action: e['action'],
    version_id: e['version_id'] ?? null,
    replaced_version_id: e['replaced_version_id'] ?? null,
    actor_id: e['actor_id'],
    approved_by: e['approved_by'] ?? null,
    review_note: e['review_note'],
    at: iso(e['created_at']),
  }));
}

export async function getConfigVersion(cloud: Cloud, staff: StaffPrincipal, versionId: string): Promise<ConfigVersionView & { history: ConfigHistoryEntry[] }> {
  const row = await loadVersion(cloud.db, staff, versionId);
  return { ...versionView(row), history: await historyOf(cloud.db, versionId) };
}

export async function diffConfigVersions(cloud: Cloud, staff: StaffPrincipal, fromId: string, toId: string): Promise<ConfigDiff & { from: string; to: string }> {
  const from = versionView(await loadVersion(cloud.db, staff, fromId));
  const to = versionView(await loadVersion(cloud.db, staff, toId));
  return { from: from.version_id, to: to.version_id, ...diffContent(from.content, to.content) };
}

interface Review {
  reviewNote: string;
  approvedBy?: string;
}

function checkReview(review: Review, source: ConfigSource | null, activating: boolean): { note: string; approver: string | null } {
  const note = reviewText(review.reviewNote, CONFIG_LIMITS.maxNoteChars);
  const approver = reviewText(review.approvedBy, 120) || null;
  if (activating && source === 'TRAINING_IMPORT' && !approver) {
    throw new HttpError(409, 'APPROVAL_REQUIRED', 'This version came from a training export: give the approver name and the review note to activate it.');
  }
  if (!note) throw new HttpError(400, 'REVIEW_NOTE_REQUIRED', 'Give a review note: why this change, and who checked it.');
  return { note, approver };
}

async function record(
  tx: Db,
  staff: StaffPrincipal,
  e: { action: 'ACTIVATE' | 'ROLLBACK'; scope: Scope; versionId: string | null; replacedId: string | null; source: ConfigSource | null; note: string; approver: string | null; versionNumber: number | null; sha: string | null },
): Promise<void> {
  await tx.query(
    `INSERT INTO assistant_config_events (event_id, scope_key, tenant_id, dealership_id, action, version_id, replaced_version_id, version_source, actor_id, approved_by, review_note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [newId('ace'), e.scope.scopeKey, e.scope.tenantId, e.scope.dealershipId, e.action, e.versionId, e.replacedId, e.source, staff.userId, e.approver, e.note],
  );
  await audit(tx, {
    tenantId: e.scope.tenantId,
    actorType: 'staff',
    actorId: staff.userId,
    action: e.action === 'ACTIVATE' ? 'ASSISTANT_CONFIG_ACTIVATED' : 'ASSISTANT_CONFIG_ROLLED_BACK',
    target: e.versionId ?? e.replacedId ?? e.scope.scopeKey,
    data: {
      scope: e.scope.scope,
      dealership_id: e.scope.dealershipId,
      version_id: e.versionId,
      version_number: e.versionNumber,
      replaced_version_id: e.replacedId,
      source: e.source,
      content_sha256: e.sha,
      approved_by: e.approver,
      review_note: e.note,
    },
  });
}

const scopeFromRow = (r: Row): Scope => ({ scope: r['scope'], scopeKey: r['scope_key'], tenantId: r['tenant_id'] ?? null, dealershipId: r['dealership_id'] ?? null });

/** Makes a DRAFT or RETIRED version the ACTIVE one of its scope; the version ACTIVE before becomes RETIRED. */
export async function activateConfigVersion(cloud: Cloud, staff: StaffPrincipal, versionId: string, review: Review): Promise<ConfigVersionView> {
  return cloud.db.tx(async (tx) => {
    const first = await loadVersion(tx, staff, versionId);
    const scope = scopeFromRow(first);
    assertWrite(staff, scope);
    const { note, approver } = checkReview(review, first['source'], true);
    await lockScope(tx, scope.scopeKey);
    const target = await loadVersion(tx, staff, versionId, true);
    if (target['state'] === 'ACTIVE') throw new HttpError(409, 'ALREADY_ACTIVE', 'This version is already active.');
    const current = await tx.one("SELECT * FROM assistant_config_versions WHERE scope_key = $1 AND state = 'ACTIVE' FOR UPDATE", [scope.scopeKey]);
    if (current) await tx.query("UPDATE assistant_config_versions SET state = 'RETIRED', retired_at = now() WHERE version_id = $1", [current['version_id']]);
    const row = (await tx.one(
      `UPDATE assistant_config_versions SET state = 'ACTIVE', activated_at = now(), retired_at = NULL, previous_active_id = $2, approved_by = $3
       WHERE version_id = $1 RETURNING *`,
      [versionId, current?.['version_id'] ?? null, approver],
    ))!;
    await record(tx, staff, {
      action: 'ACTIVATE', scope, versionId, replacedId: current?.['version_id'] ?? null, source: row['source'], note, approver,
      versionNumber: Number(row['version_number']), sha: row['content_sha256'],
    });
    return versionView(row);
  });
}

/**
 * Goes back to the version that was ACTIVE before the current one was activated, unchanged. A dealership whose first
 * override is rolled back has no override afterwards (the global configuration alone); the global configuration is
 * never rolled back to nothing (409 NOTHING_TO_ROLL_BACK). Returns the version now ACTIVE, or the retired override.
 *
 * The caller names the version it rolls back from (expectedActiveVersionId). If another one is ACTIVE now, nothing
 * moves (409 ACTIVE_VERSION_CHANGED), so a retried request (its answer lost) never goes back a second step.
 */
export async function rollbackConfig(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { dealershipId?: string | null; expectedActiveVersionId: string } & Review,
): Promise<ConfigVersionView> {
  const expected = typeof input.expectedActiveVersionId === 'string' ? input.expectedActiveVersionId.trim() : '';
  if (!expected) throw new HttpError(400, 'INVALID_INPUT', 'expected_active_version_id: name the version that is active now (the one to roll back from)');
  const scope = await scopeOf(cloud.db, staff, input.dealershipId);
  assertWrite(staff, scope);
  return cloud.db.tx(async (tx) => {
    await lockScope(tx, scope.scopeKey);
    const current = await tx.one("SELECT * FROM assistant_config_versions WHERE scope_key = $1 AND state = 'ACTIVE' FOR UPDATE", [scope.scopeKey]);
    if (!current) throw new HttpError(409, 'NOTHING_TO_ROLL_BACK', 'No version is active in this scope: there is nothing to roll back.');
    if (current['version_id'] !== expected) {
      throw new HttpError(409, 'ACTIVE_VERSION_CHANGED', `The active version is ${current['version_id']}, not ${expected}. Nothing was rolled back. Check with list first.`);
    }
    if (scope.scope === 'GLOBAL' && !current['previous_active_id']) {
      throw new HttpError(409, 'NOTHING_TO_ROLL_BACK', 'There is no earlier active version to go back to.');
    }
    const previousId: string | null = current['previous_active_id'] ?? null;
    const previous = previousId ? await tx.one('SELECT * FROM assistant_config_versions WHERE version_id = $1 FOR UPDATE', [previousId]) : undefined;
    const { note, approver } = checkReview(input, previous?.['source'] ?? null, false);
    const retired = (await tx.one("UPDATE assistant_config_versions SET state = 'RETIRED', retired_at = now() WHERE version_id = $1 RETURNING *", [current['version_id']]))!;
    let active: Row | undefined;
    if (previous) {
      active = (await tx.one("UPDATE assistant_config_versions SET state = 'ACTIVE', activated_at = now(), retired_at = NULL WHERE version_id = $1 RETURNING *", [previous['version_id']]))!;
    }
    await record(tx, staff, {
      action: 'ROLLBACK', scope, versionId: active?.['version_id'] ?? null, replacedId: current['version_id'], source: active?.['source'] ?? null, note, approver,
      versionNumber: active ? Number(active['version_number']) : null, sha: active?.['content_sha256'] ?? null,
    });
    return versionView(active ?? retired);
  });
}
