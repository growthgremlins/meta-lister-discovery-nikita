// Account ids for the headed-browser measurement script. They must satisfy `isSafeId` (src/shared/ids.ts:
// /^[a-z0-9]+_[a-z0-9]+$/, at most 64 characters), because BrowserSupervisor refuses any other id for a profile path.
// The G10 window W2f failed on the old ids `acc1` and `acc2` (no underscore).

/** The id for the 1-based account number i, for example `acc_m1`. */
export function measureAccountId(i) {
  return `acc_m${i}`;
}

/** Ids for accounts 1..n. */
export function measureAccountIds(n) {
  return Array.from({ length: n }, (_, i) => measureAccountId(i + 1));
}
