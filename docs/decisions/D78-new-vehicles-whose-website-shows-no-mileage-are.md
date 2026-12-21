# D78: New vehicles whose website shows no mileage are listed at 0 miles

- **ID:** D78
- **Date:** 2026-12-02
- **Status:** Current
- **Status in the original record:** recorded from session notes, 2026-12-02
- **Source:** Recorded from session notes, 2026-12-02 (memory note `d53-inventory-sprint`); BUILD_LOG 2026-12-02 inv-sprint-owner-choices (PR #255).

## Decision

Owner decision, 2026-12-02: "New vehicles whose page shows no mileage are listed with 0 miles." Built as the sync rule `listNewWithoutMileage`, on by default for a source created from the Dealer.com type (staff can turn it off under Sync rules); the rule's general default stays off. This sets the rule that D53b's engineering decision left off by default.
