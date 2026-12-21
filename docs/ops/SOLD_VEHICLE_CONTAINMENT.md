# Sold vehicle containment (Facebook)

**In force until a supervised live retire passes.** Live retire on Facebook: **NOT RUN**.
Every result in this repo is testmarket only. Every Facebook selector, path and phrase named here is **UNVERIFIED**
against live Facebook.

## Why this exists

When a vehicle sells, its Marketplace listing must stop showing it as for sale. Today the platform cannot do that on
Facebook:

- The Store-UI adapter refuses every retire: `retireListing` and `getListing` throw
  `facebook update/retire not supported in the pilot` (`src/worker/adapters/store_ui_facebook.ts:598-600`). The
  executor turns that refusal into `FAILED_NOT_SENT` / `PRECONDITION_FAILED` (`src/worker/executor.ts:66`). Nothing
  is clicked.
- `src/worker/adapters/facebook_retire.ts` (task ret-1) holds the retire and its read-back, but nothing wires it in
  yet. Task fbw-1 does that. It is tested only on fixture pages (SIMULATED).

Until both are done and a live retire passes, **a person** retires the listing and the platform only records it.

## 1. How a sold vehicle is noticed

| Path | What happens in the platform | Notes |
|---|---|---|
| Inventory sync | The planner gives a LIVE listing a RETIRE plan when its vehicle is SOLD or gone from the feed (`src/cloud/services/listing-planner/planner.ts`). | The plan is **held** while the source is stale or its last run FAILED or was PARTIAL (`SOURCE_STALE`), and while the listing has an UNKNOWN job (`WAITING_RECONCILIATION`). A held plan does nothing on its own. |
| Staff Retire press | The Retire button on `/listings` (LIVE or RETIRING listings) calls `requestListingRetire`. The listing becomes RETIRING and one RETIRE_LISTING job is queued (`src/cloud/services/jobs.ts:352-377`). | On the pilot account the job also needs a single-use owner approval (`src/cloud/services/pilot-gate.ts`, `RETIRE_LISTING`). |
| Salesperson report | The salesperson tells the dealership manager or Dreidas support that the car is sold or on a deposit. | No platform signal. Staff then press Retire (row above). |

Whichever path comes first starts the containment. The others are no longer needed for that vehicle.

## 2. The exception it raises

- The RETIRE_LISTING job ends `FAILED_NOT_SENT`, reason `PRECONDITION_FAILED`, error
  `facebook update/retire not supported in the pilot`. It shows under "Stopped jobs" on the exceptions page and raises
  `LISTING_JOB_FAILED` on `/admin/health` ([PILOT_OPERATIONS.md](PILOT_OPERATIONS.md), 2.1 and 2.3).
- The listing stays **RETIRING**. It does not become RETIRED, because no retire was verified.
- A held plan raises `SOURCE_STALE` or `SOURCE_FAILED` (source) or keeps `JOB_UNKNOWN` open (unknown job).

**Treat every RETIRING Facebook listing with a stopped RETIRE job as an open containment item.** Do not start the job
again: it would be refused the same way.

## 3. Who marks it sold on Facebook, and by when

- **Who:** the salesperson who owns the Facebook account the listing is on. They sign in themselves, on their own
  device or on their profile on the dealership box. If the account belongs to the owner's pilot (the owner's own
  account), the owner does it.
- **What:** open the seller's list (`/marketplace/you/selling`), open **this exact listing** (match the item id in
  the listing's `external_listing_id` on `/admin/listings`, not only the title), and press **Mark as sold**. Use
  Delete only if the dealership asks for it.
- **By when:** within **4 business hours** of the notice in section 1, and before the end of the same business day.
  This is a proposed default. The owner may set a different time.
- **Never:** do not use another person's account; do not get around a login check, checkpoint or restriction; if
  Facebook asks for any of those, stop and follow [PILOT_OPERATIONS.md](PILOT_OPERATIONS.md), 2.4 (M10).
- Look-alike listings (same year, make, model and price) can exist. If two cards look the same, open each one and
  check the item id. If the id is not clear, do not mark either one; tell Dreidas support.

## 4. How the read-only seller-list reader confirms it is gone

The check reads pages and never clicks.

**Today (before fbw-1).** No standalone read command exists yet; `readSellingCards` runs only inside the Store-UI
create read-back. So Dreidas support confirms by looking:

1. On the account's profile, open `https://www.facebook.com/marketplace/item/<external_listing_id>/`.
   Retired means: the page shows the Sold state (no "Mark as sold" control), or "This listing is no longer
   available".
2. If the item page does not settle it, open `/marketplace/you/selling`. Retired means the item id is no longer on the
   active list. A long list may be paged: if not every card has loaded, this is **not** proof.
3. Write the result, the time and who checked in the containment record (section 5).

**After fbw-1.** `verifyFacebookRetired` (`src/worker/adapters/facebook_retire.ts`) does the same two reads for
VERIFY_OPERATION: item page first, then the seller's list. It answers:

| Answer | Means |
|---|---|
| `absent` (`SOLD`, `GONE` or `OFF_LIST`) | the listing is no longer active: the retire took effect |
| `present` | still active (Facebook absence is never treated as definitive) |
| `unknown` | settles nothing: read again later, never press again |
| SessionLostError / `FACEBOOK_ACCOUNT_RESTRICTED` | the account is signed out, challenged or restricted: pause it (M10) |

`OFF_LIST` rests on the list alone and is weaker evidence than `SOLD` or `GONE`.

## 5. How the job is closed

**Today.**

1. The stopped RETIRE_LISTING job stays as it is. It is the record that the platform did not act.
2. Dreidas support adds a containment note: vehicle, listing id, external id, who marked it sold, when, and the
   result of the check in section 4. Put it in the dealership's support thread until a dashboard field exists.
3. The listing stays RETIRING in the platform. Do not change its row by hand (no unsanctioned data change).
   After fbw-1 ships, start one RETIRE job for each such listing. Its precheck reads the page, sees the listing sold
   or gone and ends without a click (`ALREADY_RETIRED`). The listing then becomes RETIRED.

**After fbw-1.**

- A verified retire sets the listing RETIRED (`src/cloud/services/jobs.ts:798-799`).
- An UNKNOWN retire (cut confirm, unclear read-back, session lost after the click) is settled only by
  "Check what happened" on the job page or `admin reconcile` (VERIFY_OPERATION). It is never pressed again.

## 6. Pilot Dealer: what the blocked website means

- The platform does not read Pilot Dealer's inventory ([PILOT_DEALER_PILOT.md](PILOT_DEALER_PILOT.md), identity table,
  "Inventory site": `https://www.pilot-toyota.example`). Earlier automated reads of the dealer site were blocked by the
  site. That is reported, not re-tested here. Do not try to get around the block.
- So for Pilot Dealer **there is no automatic sold detection**: the inventory sync path in section 1 never fires, and
  no RETIRE plan appears on its own.
- The triggers are only the **staff Retire press** and the **salesperson report**. At the start of each business day,
  the dealership manager confirms with the sales team which listed vehicles sold the day before. Staff press Retire
  for each one.
- This holds until a sanctioned inventory source for Pilot Dealer exists (a feed or export the dealership provides).

## 7. Live retire procedure (session 98 only) — NOT RUN

Only session 98 (sole owner of the G10, cloudhost and the deployed cloud) runs this, with the owner's explicit
approval for this exact listing through the pil-3 gate. Builders do not run it.

1. Pick one listing the owner approved for retire, with its `external_listing_id` from a verified create.
2. Before: read the item page and the seller's list (section 4). Record: active, one card with this id, no look-alike.
3. Run the retire once through the job ledger (after fbw-1) with the default mode, Mark as sold.
4. Record the job outcome. `VERIFIED` passes. An UNKNOWN outcome is settled by VERIFY_OPERATION only.
5. After: read the item page and the seller's list again and record what they show.
6. Write down every selector, path or phrase that differed from `facebook_retire.ts`. Do not edit code on the box.
7. The result goes into the build log as LIVE, with the date. Only then can this containment be retired.

Result: **NOT RUN**.
