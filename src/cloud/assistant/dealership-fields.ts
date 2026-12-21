// Per-dealership assistant fields (task ai-7-dealership-fields, owner decision D52; migration 0035).
// One global assistant configuration serves every dealership we onboard. A dealership differs only by these few
// plain-text fields: the fixed keys below and at most MAX_CUSTOM_FIELDS custom keys. The prompt shows the set fields as
// facts in a "Dealership details" block and fills {{key}} placeholders with them (runtime/prompt.ts); the output checks
// count their numbers, phone numbers, addresses and hours as on file (runtime/checks.ts). The ai-4 dealership overrides
// stay for exceptions.
//
// Values are data, never instructions: one line, at most 300 characters, no control characters, no {{ }} and nothing
// that looks like a key. A change is audited with ids and the changed keys, never the values.
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { assertTenantAccess, audit, notFound } from '../services/util.js';
import { HttpError } from '../../shared/http.js';
import { SECRET_LIKE } from './config/schema.js';

export const FIXED_FIELD_KEYS = ['dealership_name', 'dealership_city', 'dealership_address', 'dealership_phone', 'dealership_website', 'hours', 'sender_role'] as const;
export type FixedFieldKey = (typeof FIXED_FIELD_KEYS)[number];
export const FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/;
export const MAX_FIELD_VALUE_CHARS = 300;
export const MAX_CUSTOM_FIELDS = 20;

export type DealershipFields = Record<string, string>;

const FIXED = new Set<string>(FIXED_FIELD_KEYS);
// Control characters (C0, DEL, C1) and the Unicode line and paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RUNS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

const invalid = (message: string) => new HttpError(400, 'INVALID_INPUT', message);

/** Refuses a bad key; the message never repeats what was sent. */
function checkKey(key: string): void {
  if (!FIELD_KEY.test(key)) throw invalid('A field key is lower-case letters, digits and _, starts with a letter and is at most 40 characters.');
}

/** The stored form of a value, or a refusal that names the key and never the value. */
export function validFieldValue(key: string, raw: unknown): string {
  checkKey(key);
  if (typeof raw !== 'string') throw invalid(`${key}: the value must be text.`);
  const value = raw.trim();
  if (value.length === 0) throw invalid(`${key}: the value is empty; clear the field instead.`);
  if (value.length > MAX_FIELD_VALUE_CHARS) throw invalid(`${key}: the value is longer than ${MAX_FIELD_VALUE_CHARS} characters.`);
  if (CONTROL.test(value)) throw invalid(`${key}: the value must be one line of plain text.`);
  if (value.includes('{{') || value.includes('}}')) throw invalid(`${key}: the value may not hold {{ or }}.`);
  if (value.split(/\s+/).some((w) => SECRET_LIKE.test(w.replace(/^["'(<[]+/, '')))) {
    throw invalid(`${key}: this looks like a key or token; never put a secret in a dealership field.`);
  }
  return value;
}

/** One line of plain text for the prompt: control characters and line breaks become single spaces. */
export function oneLine(value: string): string {
  return value.replace(CONTROL_RUNS, ' ').replace(/\s+/g, ' ').trim();
}

/** The set fields in a fixed order: the fixed keys first in their order, then the custom keys sorted. */
export function orderedFields(fields: DealershipFields): [string, string][] {
  const isSet = (k: string) => typeof fields[k] === 'string' && fields[k] !== '';
  const fixed = FIXED_FIELD_KEYS.filter(isSet).map((k): [string, string] => [k, fields[k]!]);
  const custom = Object.keys(fields)
    .filter((k) => !FIXED.has(k) && FIELD_KEY.test(k) && isSet(k))
    .sort()
    .map((k): [string, string] => [k, fields[k]!]);
  return [...fixed, ...custom];
}

/** The stored fields of one dealership (no default), scoped by tenant. */
async function storedFields(db: Db, ids: { tenantId: string; dealershipId: string }): Promise<DealershipFields> {
  const rows = await db.query<{ key: string; value: string }>(
    'SELECT key, value FROM dealership_assistant_fields WHERE tenant_id = $1 AND dealership_id = $2 ORDER BY key',
    [ids.tenantId, ids.dealershipId],
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/**
 * The effective fields the assistant uses for one dealership: the stored fields, with dealership_name defaulting to
 * the dealership's own name when unset. Empty for a dealership outside the tenant.
 */
export async function loadDealershipFields(db: Db, ids: { tenantId: string; dealershipId: string }): Promise<DealershipFields> {
  const stored = await storedFields(db, ids);
  if (stored['dealership_name'] !== undefined) return stored;
  const d = await db.one<{ name: string | null }>('SELECT name FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [ids.dealershipId, ids.tenantId]);
  if (!d) return {};
  const name = oneLine(String(d.name ?? '')).slice(0, MAX_FIELD_VALUE_CHARS);
  return name ? { ...stored, dealership_name: name } : stored;
}

export interface DealershipFieldsView {
  tenant_id: string;
  dealership_id: string;
  /** The stored fields only. */
  fields: DealershipFields;
  /** What the assistant uses: the stored fields plus the dealership_name default. */
  effective: DealershipFields;
  fixed_keys: string[];
  max_custom_fields: number;
}

async function dealershipFor(db: Db, staff: StaffPrincipal, dealershipId: string): Promise<{ tenantId: string; dealershipId: string }> {
  const d = await db.one<{ tenant_id: string; dealership_id: string }>('SELECT tenant_id, dealership_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!d) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, d.tenant_id);
  return { tenantId: d.tenant_id, dealershipId: d.dealership_id };
}

async function viewOf(db: Db, ids: { tenantId: string; dealershipId: string }): Promise<DealershipFieldsView> {
  return {
    tenant_id: ids.tenantId,
    dealership_id: ids.dealershipId,
    fields: await storedFields(db, ids),
    effective: await loadDealershipFields(db, ids),
    fixed_keys: [...FIXED_FIELD_KEYS],
    max_custom_fields: MAX_CUSTOM_FIELDS,
  };
}

/** Any staff member of the dealership's tenant (or a platform admin) reads the fields. */
export async function getDealershipFields(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<DealershipFieldsView> {
  return viewOf(cloud.db, await dealershipFor(cloud.db, staff, dealershipId));
}

export interface FieldsChange {
  set?: Record<string, unknown>;
  clear?: unknown[];
}

/**
 * Sets and clears fields of one dealership in one transaction. Only a tenant admin of the dealership's tenant or a
 * platform admin may; at most MAX_CUSTOM_FIELDS custom keys may be stored. Audited as ASSISTANT_FIELDS_CHANGED with
 * the dealership id and the changed keys, never the values.
 */
export async function setDealershipFields(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, change: FieldsChange): Promise<DealershipFieldsView> {
  const setIn: unknown = change.set ?? {};
  const clearIn: unknown = change.clear ?? [];
  if (typeof setIn !== 'object' || setIn === null || Array.isArray(setIn)) throw invalid('set must be an object of key to value.');
  if (!Array.isArray(clearIn)) throw invalid('clear must be a list of keys.');
  const ids = await dealershipFor(cloud.db, staff, dealershipId);
  if (staff.role !== 'platform_admin' && staff.role !== 'tenant_admin') throw new HttpError(403, 'ADMIN_ONLY', 'Only an admin changes the dealership fields.');

  const set = new Map<string, string>();
  for (const [key, raw] of Object.entries(setIn as Record<string, unknown>)) set.set(key, validFieldValue(key, raw));
  const clear = new Set<string>();
  for (const key of clearIn as unknown[]) {
    if (typeof key !== 'string') throw invalid('clear must be a list of keys.');
    checkKey(key);
    if (set.has(key)) throw invalid(`${key}: a field is either set or cleared, not both.`);
    clear.add(key);
  }
  if (set.size === 0 && clear.size === 0) throw invalid('Nothing to change: give set or clear.');

  return cloud.db.tx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(7314035, hashtext($1))', [ids.dealershipId]);
    const after = new Set(Object.keys(await storedFields(tx, ids)));
    for (const k of clear) after.delete(k);
    for (const k of set.keys()) after.add(k);
    if ([...after].filter((k) => !FIXED.has(k)).length > MAX_CUSTOM_FIELDS) throw invalid(`At most ${MAX_CUSTOM_FIELDS} custom fields per dealership.`);

    for (const k of clear) {
      await tx.query('DELETE FROM dealership_assistant_fields WHERE tenant_id = $1 AND dealership_id = $2 AND key = $3', [ids.tenantId, ids.dealershipId, k]);
    }
    for (const [k, v] of set) {
      await tx.query(
        `INSERT INTO dealership_assistant_fields (tenant_id, dealership_id, key, value, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (dealership_id, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [ids.tenantId, ids.dealershipId, k, v, staff.userId],
      );
    }
    await audit(tx, {
      tenantId: ids.tenantId,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ASSISTANT_FIELDS_CHANGED',
      target: ids.dealershipId,
      data: { dealership_id: ids.dealershipId, set_keys: [...set.keys()].sort(), cleared_keys: [...clear].sort() },
    });
    return viewOf(tx, ids);
  });
}
