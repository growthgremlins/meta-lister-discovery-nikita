/*
 * Account assignment. The planner hands over the dealership's accounts oldest first, each marked eligible or not for
 * the vehicle at hand, and gets back the accounts to queue listings on, in the order to queue them.
 */

export type AssignmentStrategy = 'LEAST_LOADED' | 'ROUND_ROBIN' | 'PINNED';

export interface Candidate {
  accountId: string;
  eligible: boolean;
  openListings: number;
  createsInWindow: number;
}

export interface AssignmentInput {
  strategy: AssignmentStrategy;
  /** How many more listings the vehicle needs; one per account at most. */
  need: number;
  /** ROUND_ROBIN: the account that took the last turn. An id no longer in the pool restarts at the oldest account. */
  cursor: string | null;
  /** PINNED: the only account that may take the vehicle. */
  pinnedAccountId: string | null;
}

/**
 * - LEAST_LOADED: fewest open listings first, then fewest creates in the current day, then the oldest account.
 * - ROUND_ROBIN: the eligible accounts in turn, starting after the cursor and wrapping around.
 * - PINNED: the pinned account if it is eligible, otherwise nobody: the plan waits rather than going elsewhere.
 */
export function chooseAccounts(pool: readonly Candidate[], input: AssignmentInput): string[] {
  const need = Math.max(0, input.need);
  if (need === 0) return [];
  switch (input.strategy) {
    case 'PINNED': {
      const pinned = pool.find((c) => c.accountId === input.pinnedAccountId);
      return pinned?.eligible ? [pinned.accountId] : [];
    }
    case 'ROUND_ROBIN': {
      const at = pool.findIndex((c) => c.accountId === input.cursor);
      const turns = [...pool.slice(at + 1), ...pool.slice(0, at + 1)];
      return turns.filter((c) => c.eligible).slice(0, need).map((c) => c.accountId);
    }
    case 'LEAST_LOADED':
      return pool
        .map((c, age) => ({ c, age }))
        .filter(({ c }) => c.eligible)
        .sort((x, y) => x.c.openListings - y.c.openListings || x.c.createsInWindow - y.c.createsInWindow || x.age - y.age)
        .slice(0, need)
        .map(({ c }) => c.accountId);
  }
}
