# D50: Inventory is collected on the dealership box

- **ID:** D50
- **Date:** 2026-11-29
- **Status:** Proposed, not adopted: direction approved by the owner 2026-11-30; specification revision 3 awaits owner approval in draft PR #245. D53b calls it the long-term architectural reference.
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md` on branch `task/doc-28-distributed-inventory-spec` (draft PR #245, head 90c6e64), row D50; added in commit de418ee (2026-11-29). Not on the baseline.

## Decision

**Inventory is collected on the dealership box; the cloud stays authoritative.** Owner directive, 2026-11-29 ("Distributed Inventory Tracking Architecture", pasted by the owner), in summary: inventory collection and monitoring run on each dealership's dedicated mini PC, not centrally in the cloud; the cloud remains the authoritative inventory database and orchestration layer. Also from the directive: dealership websites are the primary source, with no dependence on feeds, DMS access or third-party integrations for onboarding; collection is independent of salesperson Facebook browser sessions; access restrictions are respected, and explicit denials are detected and reported without circumventing them; no second inventory system beside the existing one; no product implementation before the consolidated specification has been presented for owner review. Reverses the 'cloud-only' note in the inventory code headers; D24 stands

## Notes and precedence

Spec: `docs/specs/DISTRIBUTED_INVENTORY.md` (task doc-28; revision 3; spec only, nothing built, awaiting owner approval). **Owner review, 2026-11-30** (direction approved; revision 2 not approved for implementation): website-only collection; authorized HTTP and browser-rendered collection in the first delivery; no circumvention of explicit website access restrictions; cloud authoritative; box collection is the production default; no automatic cloud fallback; native listing price editing, not retire-and-relist; automatic retirement after live acceptance; configurable synchronization intervals; verified vehicle source URLs written by the sync; centrally managed dealership website origins; keep the existing dealership record paired to the box, subject to confirming the live records before modifying them. Implementation does not begin until the revised specification is approved. The spec's section 17 lists the seven items still needing the owner
