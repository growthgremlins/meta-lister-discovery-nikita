# Dealership setup and warm-up from the dashboard (D47)

Status: spec only. The warm-up numbers below follow D48 (the owner's Best Practices sheet) and replace D43's 2-a-day; build tasks pil-warmup-sheet-policy and dsh-warmup-phases. Nothing here is built. Live Facebook behaviour of unattended posting is UNVERIFIED until the first Pilot Dealer account warms up. O01/O02 are not marked passed.

## Goal
A Dreidas admin (`platform_admin`) sets a dealership up end to end in the dashboard, with no engineer step, and starts each salesperson's warm-up from there. The owner's direction: the pilot now targets live Facebook Marketplace; testmarket is a test tool.

## The flow
1. Create the dealership.
2. Pair its box with a pairing code (done during box prep, unchanged).
3. Add the inventory feed.
4. Add the salespeople.
5. Copy each person's sign-in link and send it.
6. The person signs in on Facebook through the link.
7. Set the person's cities, hours and warm-up.
8. Press **Start warm-up**.

## Build units
| Task id | Where | What |
|---|---|---|
| pil-db-facebook-posting-switch | cloud | Per-account Facebook posting switch in the database. `platform_admin` only, audited, no cap on accounts. The old `META_LISTER_PILOT_FACEBOOK_ACCOUNT(S)` list is refused at start. |
| wkr-fb-accounts-from-cloud | box | `META_LISTER_FACEBOOK_ACCOUNTS=from-cloud`: the worker takes its account list from the cloud, so no per-salesperson edit on the box. |
| dsh-banner-live | dashboard | The status banner says whether anyone is live on Facebook. |
| dsh-dealership-setup-page | dashboard | The checklist page for the flow above and the Start warm-up button. |

## Start warm-up
Preconditions, all checked before the button works:
- the account is signed in with no identity hold;
- its box is online;
- at least one city is set;
- the dealership has an inventory source with vehicles;
- the master switches are on.

Effect: the account goes to UNATTENDED with the D48 warm-up defaults (below) unless the admin already set other limits. Its creates go out without a per-post approval. Supervised brings per-post approval back for that account. Cars are picked automatically from the dealership's inventory (pil-4f auto-assign); manual assignment stays.

## Warm-up phases (D48, replaces D43's 2-a-day)
The ramp copies the owner's Best Practices sheet, with Phase 1 shortened to 2 days. Counts are CREATE_LISTING per dealership-local day; the last entry holds.

| Days after Start warm-up | Phase | New listings a day | Spacing |
|---|---|---|---|
| 1-2 | 1 Shop, don't post | 0 | none posted |
| 3-7 | 2 First listings | 1 | at least 24 hours between two new listings |
| 8-14 | 3 Two a day | 2 | at least 2 hours between |
| 15-27 | 4 Build up to 15 | 3, 4, 5, ... 15 (one more each day) | at most 5 in any 60 minutes |
| 28 on | 4 | 15 | at most 5 in any 60 minutes |

Always, in every phase:
- At most 5 new listings in any 60 minutes per account.
- New listings only inside the dealership-time windows 07:00-10:00, 12:00-13:00 and 17:00-19:00.
- Replies stay at 0 per hour. The salesperson answers messages; automatic replies stay off (O02 and the reply gates unchanged).
- Limits an admin saved on the Posting page still win over these defaults.

### Phase 1: the G10 operator saves listings and joins groups (D49, amends D48 (a))
In the first 2 days after Start warm-up nothing is posted. The G10 operator (the worker's Facebook adapter, in the account's own browser, profile and display) does exactly two kinds of action for the account:
- **SAVE_LISTING**: saves Marketplace vehicle listings near the account's city, 2 a day.
- **JOIN_GROUP**: joins buy-and-sell groups from the dealership's **group list**, up to 3 a day. A Dreidas admin or the dealership's admin keeps the list in the dashboard; these are the groups the later group-posting update will post cars in.

Both run only inside the D48 posting windows (07:00-10:00, 12:00-13:00, 17:00-19:00 dealership time), at least 30 minutes apart.

The operator does not like, comment or message anyone. **Needs a person:** a group that asks membership questions or needs anything other than a plain Join is left alone and shown on the dashboard as needing a person; the operator never answers questions. The salesperson may still shop and engage by hand.

Unchanged: the pilot gate (Facebook posting switch on, Start warm-up by a Dreidas admin), the attempt ledger (durable attempt, MAYBE_SENT/UNKNOWN reconciliation, no blind retries), account isolation, and stop-on-challenge (any checkpoint, restriction or identity screen pauses the account, M10). The owner reports that Meta representatives said this is fine; that is the owner's statement, with no written Meta document in the repo. Build tasks: pil-phase1-saves-groups-cloud, wkr-phase1-saves-groups-operator, dsh-phase1-groups (not built yet).

### Skip Phase 1
At Start warm-up a Dreidas admin may tick **Already buys or sells on Marketplace: skip Phase 1**. The ramp is then the same without the two Phase 1 days (day 1 is Phase 2), and the operator's Phase 1 saves and group joins are skipped too. Owner consent does not prove Meta's authorization; O01/O02 stay EXTERNALLY_DEPENDENT.

The master switches `META_LISTER_FACEBOOK_SIGN_IN`, `META_LISTER_PILOT_UNATTENDED` and `META_LISTER_PILOT_AUTO_ASSIGN` stay server settings, turned on once with the owner's OK at install.

## The Store's description on unattended posts (fix-unattended-store-description-sha, 2026-12-03)
D47 (e): "'Start warm-up' puts the account in UNATTENDED ... its creates then go out without a per-post approval". The Store-UI operator built under str-3 still asked for a description hash a person approved for each car, so the first unattended Pilot Dealer create stopped with `STORE_DESCRIPTION_SHA_MISSING` and nothing was posted. That was a gap between the built gate and D47, not a new owner decision. Since the fix, an unattended create without an approved hash carries the marker `description_check: "UNATTENDED_V1"`; the operator reads the Store's own text, refuses it before Fill when it is empty, longer than 5000 characters, or does not name the car's year, make and model (or VIN), and otherwise types it and reports its sha256, which the cloud keeps on the listing. An approved hash, when a car has one, is still enforced; staff (Supervised) creates are unchanged. A stopped create shows why on the Problems page and the job page; the planner closes its never-sent listing (Facebook accounts only; the stuck Pilot Dealer Tundra listing included) and tries the car again within the account's limits, and holds the car (`CREATE_NOT_SENT_TWICE`) after two stops until the car changes. Details and the exact codes: `docs/ops/PILOT_FACEBOOK_GATE.md`, step 0. Both the cloud and the box worker need this release before unattended posting starts.

## What stays the same
- One car at a time per account.
- Never one car on two accounts without an admin note.
- Identity-hold pause.
- UNKNOWN outcomes are never resent.
- Facebook checks are done by the salesperson.
- No bypass of any Facebook challenge or restriction.
- Each account keeps its own warm-up, daily limit, hours and pause; the dealership and platform stops are unchanged.

## Rollout
1. Cloud release (pil-db-facebook-posting-switch, dsh-banner-live, dsh-dealership-setup-page).
2. Worker on the G10 when it is powered on at Pilot Dealer (wkr-fb-accounts-from-cloud).
3. Master switches on, with the owner's OK.
