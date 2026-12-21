# D34: Restricted, worker-controlled extension bridge for the Facebook pilot

- **ID:** D34
- **Date:** 2026-11-16
- **Status:** Current (widened by D35; the bridge build stays the rollback path)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D34; added in commit a03b980 (2026-11-16).

## Decision

**Restricted, worker-controlled extension bridge for the Facebook pilot.** The real Dreidas Market Lister extension (`DREIDAS/dreidas-market-lister`, its pinned bridge build only) may run inside the worker-controlled G10 browser as a replaceable `MarketplaceAdapter`. The cloud job ledger is the only scheduler: the extension's legacy standalone scheduler, auto-posting, alarms and Windows/localhost dashboard stay excluded and are not in the bridge build. Every side effect goes through the worker's durable attempt ledger (MAYBE_SENT/UNKNOWN, reconciliation, no blind retries) and the pil-3 Facebook pilot gate (one single-use owner approval per operation). First live account: **the owner's own Facebook account** in a separate G10 pilot profile, signed in by the owner through the remote viewer; credentials and session stay in the G10 browser. The live test is one explicitly approved vehicle, payload and Publish, and one approved reply to an existing thread. Not Founder B's key, profile or identity (Founder B stays the intended first on-site Pilot Dealer operator)

## Notes and precedence

2026-11-16, owner in conversation (an updated owner directive to finish cycles 2 and 3, item 12). Narrows D09 for this pilot only. The extension repo relaxes its "never auto-click Publish" rule for the bridge build only (`docs/decisions/D34-bridge-publish.md` there). **Not authorized:** bulk publishing, unsolicited messages, challenge or checkpoint bypass, account switching, autonomous activity beyond the approved test. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
