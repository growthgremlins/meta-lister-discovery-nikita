import type { output, ZodTypeAny } from 'zod';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { StaffPrincipal } from '../context.js';
import { isTransientConflict, isUniqueViolation, type Db } from '../db/db.js';

export function notFound(code = 'NOT_FOUND'): HttpError {
  return new HttpError(404, code);
}

/** Tenant isolation: anything outside the caller's tenant simply does not exist for them. */
export function assertTenantAccess(principal: StaffPrincipal, tenantId: string): void {
  if (principal.role !== 'platform_admin' && principal.tenantId !== tenantId) throw notFound();
}

export function parseOr400<S extends ZodTypeAny>(schema: S, value: unknown): output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, 'INVALID_INPUT', first ? `${first.path.join('.') || 'body'}: ${first.message}` : 'invalid input');
  }
  return parsed.data;
}

export function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

export function usd(cents: number): string {
  const dollars = Math.round(cents / 100);
  return `$${String(dollars).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

/**
 * Retries once when a concurrent request won a unique-index race; the second run then finds the winner's row. Also once
 * when Postgres rolled the transaction back to break a deadlock or a serialization conflict (40P01, 40001; #459): every
 * caller wraps one whole transaction that is already safe to run twice. Lock and statement timeouts are not retried.
 */
export async function retryOnUniqueRace<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isUniqueViolation(err) && !isTransientConflict(err)) throw err;
    return run();
  }
}

export async function audit(
  db: Db,
  entry: { tenantId: string | null; actorType: string; actorId: string | null; action: string; target?: string; data?: unknown },
): Promise<void> {
  await db.query(
    'INSERT INTO audit_events (audit_id, tenant_id, actor_type, actor_id, action, target, data) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)',
    [newId('aud'), entry.tenantId, entry.actorType, entry.actorId, entry.action, entry.target ?? null, JSON.stringify(entry.data ?? {})],
  );
}
