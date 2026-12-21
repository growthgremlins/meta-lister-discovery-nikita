# Store-UI adapter: steps the worker adds to the Store's fill

The Store-UI adapter (`src/worker/adapters/store_ui_facebook.ts`, owner decision D35) drives the Store extension 1.3.0
through its own interface: the side panel opens, the operator clicks Fill on Facebook, and the Store's fill banner reaches its final text. Then the worker checks
the create form and clicks Next and Publish. This page covers what the worker does itself between the fill banner
and the Publish click. Every result is testmarket only.

## Location: the listing city (cty-2, owner decision D46)

The Store never fills Facebook's Location field. Since cty-1 a listing package may carry `location`, the city that the
cloud chose for the account. The rest of this section applies only when the package has one.

1. **Find the field the way the Store does.** The Store's `queue-*.js` (function `dl`, pinned source 0d14a5c) finds Location in two ways:
   - the `<input>` of a `<label>` that holds a `<span>` whose trimmed text is exactly `Location` (Spanish
     `Ubicación`);
   - failing that, `input[aria-label="Location"]`.

   The worker needs exactly one such input. If there is none, or more than one, the job stops.
2. **Type the city.** The worker clicks the field, clears it, and types the city key by key, so that the field runs
   its own suggestion search.
3. **Pick the suggestion.** The worker waits up to `locationMs` (15 s by default) for a suggestion list
   (`[role=listbox] [role=option]`). It reads each suggestion's first line, then clicks:
   - the one suggestion whose first line equals the city, ignoring letter case, accents and the spacing around commas;
   - failing that, for a city written without a region (`Austin`), the one suggestion whose text before the first comma
     equals it (`Austin, Texas`).

   With no such suggestion for a city written with its region (`Fairview, Texas`), the worker clears the field, types
   only the town (`Fairview`) and waits once more (#413). The suggestion it picks must still be the full city, so the
   same town in another state is never picked.

   The worker clicks nothing in these cases, and the step ends with `STORE_LOCATION_NOT_FOUND` (with the AI helper on,
   it may try next: `OPERATOR_ASSIST.md`):
   - there is no such suggestion;
   - two suggestions tie, for example `Austin` offered as both `Austin, Texas` and `Austin, Minnesota`.
4. **Pre-publish check.** `checkStoreForm` reads the approved fields as before. With a city in the package it also
   reads Location, and the field must show that city under the same matching rule.

| Reason | When | Job ends |
| --- | --- | --- |
| `STORE_LOCATION_INVALID` | the package's `location` is not a non-empty text of at most 80 characters | refused before anything is opened |
| `STORE_LOCATION_NOT_FOUND` | no single Location field, or no suggestion that is the city (none, or a tie) | `FAILED_NOT_SENT`, nothing published |
| `STORE_LOCATION_MISMATCH` | after the pick, the field shows another city (or no single field) | `FAILED_NOT_SENT`, nothing published |

A mismatch is recorded like every pre-publish refusal: a `form-mismatch-<time>/` folder holding `report.json` and
`create-form.png`, plus one log line. The report names the field `Location` and holds the expected city and what the field
showed. No secret, token, cookie or live frame is part of it.

Without a city in the package, the worker never touches or reads the Location field. The fill, the check and the
publish behave exactly as before cty-2.

Nothing else changes:
- approvals and the pil-3 gate;
- the ramp and daily limits (D43);
- one active job per account;
- UNKNOWN handling and reconciliation;
- the identity-hold pause, stops and pauses;
- dedupe.

Automatic replies and GHL booking stay off.

### What real Facebook showed (live accounts, 2026-12-04 to 2026-12-10)

Read from the AI helper's saved control lists on the Pilot Dealer box:
- each suggestion is an option inside an option, with the same text;
- typing `Fairview` offered `Fairview, Texas` (second line `City`) next to check-in places and Fairview in Kentucky and
  Pennsylvania; on one account, typing `Fairview, Texas` offered nothing;
- after the pick the field showed `Fairview, Texas`, in all four saved runs.

Typing the town alone by script (#413) is proven only on the controlled fake so far (`test/fixtures/facebook-fake/server.ts`;
`test/worker.store-ui-location.test.ts`).

**The first live post with a city needs the owner's approval of that exact payload through the pil-3 gate, like every
live post.** If live Facebook refuses with `STORE_LOCATION_NOT_FOUND` or `STORE_LOCATION_MISMATCH`, nothing was
published. Look at the evidence folder before you change the matching rule.
