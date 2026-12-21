# D53b: Inventory production sprint: website inventory is read through the dealership box

- **ID:** D53b
- **Date:** 2026-12-01
- **Status:** Current (D78 turns the no-mileage rule on for Dealer.com sources)
- **Status in the original record:** USER_CONFIRMED (mandate); ENGINEERING (the decisions under it)
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D53 (the second row with that ID); added in commit 8ef7606 (2026-12-01).
- **History:** First recorded as D53 on 2026-12-01 in 8ef7606; renamed to resolve a duplicate. The other D53 (replies start in review, ff3f65f) was recorded about an hour earlier the same day and keeps the ID.

## Decision

**Inventory production sprint: website inventory is read through the dealership box, now.** Owner mandate, 2026-12-01 ("CRITICAL PRIORITY — Immediate Inventory Production Sprint", pasted by the owner), in summary: an execution mandate, not research or a specification; website-based acquisition only, no inventory feeds or DMS integrations; a dedicated inventory VM is preferred only if it can be done quickly and safely, without destabilizing or blindly shrinking the Marketplace environment, decided on the actual system; explicit website access restrictions are respected; the existing cloud stays the authoritative inventory database; no unverified automatic external listing edits or retirements; D50 remains the long-term architectural reference, and not every D50 task is needed before a working inventory system; existing safeguards around live external actions and production changes stay. Engineering decisions made under it (2026-12-01): option B, an isolated `meta-lister-inventory.service` in the existing VM (a second VM would need memory taken from the Marketplace VM, unmeasured); the box is a page fetcher (ordinary headed browser, no stealth, page scripts not run) and the existing cloud pipeline does the rest; a NEW vehicle whose website lists no mileage is imported with mileage empty and is listed only when the source's rule `listNewWithoutMileage` is turned on

## Notes and precedence

`docs/ops/INVENTORY_BOX_COLLECTION.md`; branch `task/inv-sprint-box-fetch`. D24 stands (robots.txt obeyed; a challenge, login wall or denial stops the run). Cloud upgrades and box installs still need the owner's go
