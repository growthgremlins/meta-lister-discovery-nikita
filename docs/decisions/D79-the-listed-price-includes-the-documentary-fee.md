# D79: The listed price includes the documentary fee

- **ID:** D79
- **Date:** 2026-12-03
- **Status:** Current
- **Status in the original record:** recorded from session notes, 2026-12-03
- **Source:** Recorded from session notes, 2026-12-03 (memory note `d53-inventory-sprint`); BUILD_LOG 2026-12-03 inv-price-with-fee.

## Decision

Owner direction, 2026-12-02 late Pacific (2026-12-03 about 03:10Z), in summary: always include the 225 documentary fee in the price, and leave in-transit out of this install. The listed price of a vehicle read from a Dealer.com website is the price WITH the documentary fee, the number the website prints as the final price ("Net Price" on a used vehicle, "Advertised Price" on a new one; Dealer.com `internetPrice`), with no fallback to the asking price. This replaces the owner's choice of earlier the same day (2026-12-02, PR #255): "List the price without the documentary fee." Leaving in-transit out kept the in-transit change out of that install; in-transit went live later with the owner's OK (audit 2026-12-04: live in 56a9144).
