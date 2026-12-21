# D90: Start warm-up skips the Phase 1 group joins by default

- **ID:** D90
- **Date:** 2026-12-08
- **Status:** Current
- **Status in the original record:** owner comment on GitHub, 2026-12-08
- **Source:** Founder B (founder), issue #376, comment 7539293859, 2026-12-08
- **Narrows:** D49 (a), the "up to 3 a day" group joins of Phase 1

## Decision

The owner's decision, in summary: Start warm-up skips the Phase 1 group joins by default until the join reader matches
live group pages; whether to remove JOIN_GROUP from the account's allowed job kinds is undecided and left as it is.

(a) The default warm-up ramp that Start warm-up fills in (only where the Posting page saved nothing) has a JOIN_GROUP
limit of 0 on every day. Phase 1 still saves 2 listings a day (D49) and posts nothing (D48). (b) JOIN_GROUP stays in
the default allowed job kinds, as the owner said; a JOIN_GROUP day limit saved on the Posting page is kept by Start
warm-up and the planner then queues joins as before. (c) The dashboard says plainly that joining the dealership's groups
is skipped for now. (d) The rest of D49 stands: the group list on the setup page, the join rules (no membership
questions answered, stop on any challenge) and the 30-minute gap between Phase 1 actions.

## Notes and precedence

Why: the first live JOIN_GROUP job (Founder B's account, 2026-12-07) stopped with FACEBOOK_JOIN_STATE_UNCLEAR; the worker's
join reader (`src/worker/adapters/facebook_phase1.ts`) does not match live group pages (#376). Built in #396: the default
ramp in `src/cloud/services/pilot-policy.ts`, the Phase 1 wording in `src/cloud/dashboard/words.ts` and
`src/cloud/dashboard/setup-page.ts`. Warm-ups started before D90 keep their saved ramp (3 joins a day) and their phase
names. Turning joins back on by default, and removing JOIN_GROUP from the allowed kinds, are open owner choices.
