// The effective assistant configuration of one dealership (task ai-4-assistant-config-versions): the ACTIVE global
// version with the dealership's ACTIVE override laid over it. Read from the database on every call (no cache), so an
// activation or rollback changes the very next reply draft with no worker, VM or G10 change.
//
// Merge rules: the override's instructions are appended after a blank line; its settings keys replace the global
// ones; an example set with the same name replaces the global set; a replay with the same id replaces the global one.
import type { Cloud, StaffPrincipal } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { assertTenantAccess, notFound } from '../../services/util.js';
import { canonicalJson, sha256Hex } from '../../../shared/crypto.js';
import type { ConfigExampleSet, ConfigReplay, ConfigSettings, StoredContent } from './schema.js';

export interface VersionRef {
  versionId: string;
  versionNumber: number;
  contentSha256: string;
  source: 'MANUAL' | 'TRAINING_IMPORT';
}

export interface EffectiveConfig {
  tenantId: string;
  dealershipId: string;
  global: VersionRef;
  override: VersionRef | null;
  instructions: string;
  settings: ConfigSettings;
  exampleSets: ConfigExampleSet[];
  replays: ConfigReplay[];
  /** Hash of the merged content: equal hashes mean the same effective configuration. */
  contentSha256: string;
}

export type ResolveResult = { ok: true; config: EffectiveConfig } | { ok: false; code: 'NOT_FOUND' | 'NOT_CONFIGURED' };

const ref = (r: Row): VersionRef => ({
  versionId: r['version_id'],
  versionNumber: Number(r['version_number']),
  contentSha256: r['content_sha256'],
  source: r['source'],
});

const contentOf = (r: Row): StoredContent => ({
  instructions: r['instructions'],
  settings: r['settings'],
  exampleSets: r['example_sets'],
  replays: r['replays'],
});

function mergeBy<T>(base: T[], over: T[], key: (item: T) => string): T[] {
  const replaced = new Map(over.map((x) => [key(x), x]));
  const merged = base.map((x) => replaced.get(key(x)) ?? x);
  const known = new Set(base.map(key));
  return [...merged, ...over.filter((x) => !known.has(key(x)))];
}

export function mergeContent(global: StoredContent, override: StoredContent | null): Omit<EffectiveConfig, 'tenantId' | 'dealershipId' | 'global' | 'override' | 'contentSha256'> {
  if (!override) {
    return { instructions: global.instructions, settings: global.settings as ConfigSettings, exampleSets: global.exampleSets, replays: global.replays };
  }
  const extra = override.instructions.trim();
  return {
    instructions: extra ? `${global.instructions}\n\n${override.instructions}` : global.instructions,
    settings: { ...global.settings, ...override.settings } as ConfigSettings,
    exampleSets: mergeBy(global.exampleSets, override.exampleSets, (s) => s.name),
    replays: mergeBy(global.replays, override.replays, (r) => r.id),
  };
}

/** The effective configuration of a dealership of the given tenant; NOT_FOUND for a dealership outside it. */
export async function resolveAssistantConfig(db: Db, input: { tenantId: string; dealershipId: string }): Promise<ResolveResult> {
  const dealer = await db.one('SELECT 1 FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [input.dealershipId, input.tenantId]);
  if (!dealer) return { ok: false, code: 'NOT_FOUND' };
  const rows = await db.query("SELECT * FROM assistant_config_versions WHERE state = 'ACTIVE' AND scope_key IN ('GLOBAL', $1)", [input.dealershipId]);
  const global = rows.find((r) => r['scope'] === 'GLOBAL');
  if (!global) return { ok: false, code: 'NOT_CONFIGURED' };
  const override = rows.find((r) => r['scope'] === 'DEALERSHIP' && r['tenant_id'] === input.tenantId) ?? null;
  const merged = mergeContent(contentOf(global), override ? contentOf(override) : null);
  return {
    ok: true,
    config: {
      tenantId: input.tenantId,
      dealershipId: input.dealershipId,
      global: ref(global),
      override: override ? ref(override) : null,
      ...merged,
      contentSha256: sha256Hex(canonicalJson(merged)),
    },
  };
}

/** The staff view of a dealership's effective configuration: 404 for a dealership of another tenant. */
export async function effectiveConfigForStaff(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<ResolveResult> {
  const d = await cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!d) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, d['tenant_id']);
  return resolveAssistantConfig(cloud.db, { tenantId: d['tenant_id'], dealershipId });
}
