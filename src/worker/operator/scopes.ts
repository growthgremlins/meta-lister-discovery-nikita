/**
 * Operator scopes (spec ADR-09). Branded, unforgeable-by-shape capability objects: the only way to obtain one is a
 * factory here, and the module keeps a private registry, so a plain object with the right fields is not accepted.
 */
declare const brand: unique symbol;
export type InspectionScope = { readonly [brand]: 'inspection' };
export type TestScope = { readonly [brand]: 'test' };
export type AttemptScope = { readonly [brand]: 'attempt'; readonly job_id: string; readonly attempt_no: number };
export type ScopeKind = 'inspection' | 'test' | 'attempt';

const registry = new WeakMap<object, ScopeKind>();
const consumed = new WeakSet<object>();

const mint = <T extends object>(obj: T, kind: ScopeKind): T => {
  const frozen = Object.freeze(obj);
  registry.set(frozen, kind);
  return frozen;
};

/** Read-only capability: screenshot, locate, expectVisible. */
export function createInspectionScope(): InspectionScope {
  return mint({}, 'inspection') as InspectionScope;
}

/** Only constructible while `NODE_ENV === 'test'` (vitest sets it) or through an explicit fixture opt-in. */
export function createTestScope(opts?: { fixture?: true }): TestScope {
  if (process.env['NODE_ENV'] !== 'test' && opts?.fixture !== true) {
    throw new Error('TestScope is only available when NODE_ENV=test or through the fixture factory');
  }
  return mint({}, 'test') as TestScope;
}

/** For the executor to call inside `act()` after MAYBE_SENT (Cycle 3). Single-use for any `commit` method. */
export function createAttemptScope(job_id: string, attempt_no: number): AttemptScope {
  return mint({ job_id, attempt_no }, 'attempt') as unknown as AttemptScope;
}

/** The kind of a scope this module minted, or undefined for anything else (forged, missing, wrong type). */
export function scopeKind(value: unknown): ScopeKind | undefined {
  return typeof value === 'object' && value !== null ? registry.get(value) : undefined;
}

/** Marks an AttemptScope used. Returns false when it was already consumed. */
export function consumeAttemptScope(scope: AttemptScope): boolean {
  if (consumed.has(scope)) return false;
  consumed.add(scope);
  return true;
}
