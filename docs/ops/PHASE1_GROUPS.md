# Facebook groups and Phase 1 progress: operator guide (owner decision D49)

Task `dsh-phase1-groups`. What staff see and do on the dashboard for the dealership's Facebook groups and for the first
two days (Phase 1) of a salesperson's warm-up. Results are **testmarket only** until the external gates O01/O02 open.
Nothing here posts anything: in Phase 1 the box saves car listings and joins groups, and cars are posted in the groups
in a later update.

## The group list

On the dealership setup page (`/admin/dealerships/<id>/setup`), step 4 **Facebook groups** lists the dealership's groups:

- the group's name (or its link when it has no name) and its link;
- how many salespeople have joined it ("1 of 3 salespeople joined");
- a **Remove** button (admins only).

The step shows **Done** once at least one group is listed. It never blocks Start warm-up: a dealership with no groups
can still start its warm-up, and its salespeople just have no groups to join.

**Add group** (admins of the dealership and Dreidas platform admins): paste the group's link, for example
`https://www.facebook.com/groups/austin.cars`, and optionally a name. Plain-word messages come back for a link that is
not a Facebook group, a group that is already in the list, or a name that is not plain text. **Remove** takes the group
off the list; the salespeople are not asked to join it any more. Both are recorded in the audit log.

Each salesperson's browser joins these groups in Phase 1, up to 3 a day.

## What each salesperson row shows in Phase 1

For a salesperson in Phase 1, step 5 (Salespeople) and the account's Posting page show:

- **Saved today: 1 of 2**: how many listings the box has saved today (dealership's time zone) of the day's limit;
- **Groups: 2 joined, 1 waiting for the group's approval, 1 needs a person**: the state of the dealership's groups for
  this salesperson. Parts with nothing in them are left out; with no join yet it says "Groups: none joined yet".

| Words | What it means |
|---|---|
| joined | the salesperson's browser is in the group |
| waiting for the group's approval | the browser asked to join; a group admin has not accepted yet. Nothing to do. |
| needs a person | see below |
| not available | the group is missing or was removed on Facebook. It is not tried again automatically; remove it from the list. |

## What "needs a person" means

Some groups ask questions before they let someone in (rules to accept, a question to answer). The box does not answer
those. The group is then listed under the salesperson with its link and this line:

> This group asks questions before letting someone in: open the salesperson's browser and join by hand, or remove the group

Two ways out:

1. **Join by hand.** Follow the link "Open the salesperson's browser" (the Browsers page, `/admin/browsers/<account>`),
   use **Take control**, join the group in the salesperson's own browser, then give the control back. Do not use another
   browser or another person's account.
2. **Remove the group** from the group list if it is not worth the effort.

A hand-joined group still shows "needs a person" in the count until a later update records it; that is a known gap, not
a sign that the join failed.

## Job names on the dashboard

The two Phase 1 kinds are called **Save a listing** and **Join a group** wherever the dashboard names a kind of work
(the Posting page's counts and ramp table, the allowed-kinds boxes). The codes `SAVE_LISTING` and `JOIN_GROUP` appear
only in the audit log and the API.
