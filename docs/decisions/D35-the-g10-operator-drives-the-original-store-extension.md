# D35: The G10 operator drives the original Store extension through its own UI

- **ID:** D35
- **Date:** 2026-11-17
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D35; added in commit 97509a0 (2026-11-17).

## Decision

**The G10 operator drives the original Store extension through its own UI.** The G10 browser operator uses the live Dreidas Market Lister Chrome Web Store build (pinned 1.3.0, extension id `hjioofifbjbeieneiaebbfglmjfahlio`) through its normal graphical interface: the existing access key (typed on the G10 by the owner, never read or typed by the operator) → dealership inventory → Send to Market Lister → Chrome side panel → vehicle queue → Fill on Facebook → approved Publish → verify. No other extension product, no re-implementation of its inventory function, no Bridge commands on this path. The operator may click Facebook's Publish only for a specifically authorized listing job whose exact vehicle and payload the owner approved beforehand (the pil-3 gate: one sha-bound approval per CREATE_LISTING); development tests against the fake Facebook may Publish without further approval. The cloud job ledger stays the only scheduler and every side effect goes through the worker's attempt ledger (MAYBE_SENT/UNKNOWN, reconciliation, no blind retries). Account isolation (one provider-leased Xvfb display per account, X11 input gated on a screen diff of that account's own window), authorization, licensing, anti-duplicate (fail closed when the colleague registry cannot be checked), recovery, the Cycle 1 profile invariants and every security control stay

## Notes and precedence

2026-11-17, owner in conversation (an owner decision approving the original Market Lister UI operator). Widens D34 for the G10 operator; the D34 bridge build stays the rollback path. The extension repo's manual-only Publish rule is relaxed for the G10 operator on approved jobs only. A real Facebook publish needs a fresh, specific owner approval (the earlier approval was consumed); no G10 deployment without its own approval. **Not authorized:** bulk publishing, unsolicited messages, challenge or checkpoint bypass, account switching, autonomous activity beyond the approved test. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
