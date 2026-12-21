# Warm-up phases: operator guide (owner decision D48)

Task `dsh-warmup-phases`. This is what staff see and set on the dashboard for the warm-up of a Facebook salesperson
account. Results are **testmarket only** until the external gates O01/O02 open. Every live Facebook action still needs
the owner's approval for that operation (pil-3 gate). These numbers are configuration, not a proven safe rate: nothing
here is measured against live Facebook.

## The four phases

**Start warm-up** on the dealership setup page (`/admin/dealerships/<id>/setup`, step 6, Dreidas platform admins only)
saves these defaults when the account has no limits of its own yet:

| Phase | Days | New listings a day | Spacing between two new listings | Row label |
|---|---|---|---|---|
| 1. Saving listings and joining groups | 2 | 0 (nothing is posted) | — | `Warm-up Phase 1 of 4: saving listings and joining groups, day X of 2` |
| 2. First listings | 5 | 1 | at least 24 hours | `Warm-up Phase 2 of 4: first listings, 1 a day, day X of 5` |
| 3. Two a day | 7 | 2 | at least 2 hours | `Warm-up Phase 3 of 4: two a day, 2 hours apart, day X of 7` |
| 4. Building up | 13 | 3, 4, 5 ... 15 | none | `Warm-up Phase 4 of 4: building up, N today (day X of 13)` |
| After the warm-up | — | up to 15 | none | `Warm-up done: up to 15 a day` |

On every day:

- New listings only start inside the posting windows **07:00-10:00, 12:00-13:00 and 17:00-19:00** in the dealership's
  time zone.
- At most **5 new listings in one hour**.
- No automatic replies.

Day 1 is the day the warm-up starts. Days are counted in the dealership's time zone.

**Skip Phase 1.** The start form has a checkbox, unticked by default: "Already buys or sells on Marketplace: skip
Phase 1 (2 days of saving listings and joining groups)". Tick it only for a salesperson who already uses Marketplace. The warm-up then
starts at Phase 2 day 1, and the audit `WARM_UP_STARTED` records `skip_phase_1: true`.

**Custom limits.** An account whose daily ramp or spacing was already saved on its Posting page keeps them, and the
checkbox does not change them. Any ramp that is not exactly the D48 one (or D48 without Phase 1) shows as
`Custom limits, day d`.

The label shows in the "Posting mode" column of step 5 (Salespeople) and as "Warm-up" under "Today's counts" on the
account's Posting page. A supervised account shows "Supervised"; a switched-off one shows "Off".

## Phase 1: what the box does (owner decision D49)

While an account is in Phase 1, the setup page and its Posting page show: "Phase 1 (2 days): nothing is posted. Each day
the box saves 2 car listings near the salesperson's city and joins up to 3 of this dealership's groups." The same box
shows once next to Start warm-up. One line under it says the salesperson may also browse Marketplace themselves. The old
by-hand instructions are gone: saving and joining are the box's job now.

The progress of each day ("Saved today", the groups joined) and what to do about a group that needs a person are in
`docs/ops/PHASE1_GROUPS.md`.

## Posting page: windows, new listings per hour, spacing

On `/admin/accounts/<id>/posting` (admins), the policy form has:

- **Posting windows**: up to 4 boxes, each like `07:00-10:00`. `24:00` may end a window, an empty box is no window, and
  at least one window is needed. Windows may not overlap and each must end after it starts.
- **New listings per hour, at most**: a whole number up to 500, or empty for no limit.
- **Spacing between two new listings**: minutes per day, separated by commas, for example `1440, 120, 0`. The first
  number is day 1 and the last holds afterwards. Each value can be up to 10080 (7 days), and empty means no spacing.

The ramp table shows the spacing of each day next to its numbers ("at least 24 hours apart", "no spacing"). "Allowed
hours" lists the windows and the time zone.

Saving follows the existing rules. Wider limits without a new acceptance reference turn unattended off, and the account
goes back to supervised. Wider limits here means any of these:

- a new allowed minute in the windows;
- a higher ramp;
- a higher cap, or the cap removed;
- a shorter spacing on any day.

With a new acceptance reference (platform admins), unattended stays on and the ramp restarts at day 1 today. Narrower
limits save without changing the mode.

## Why unattended work waits

The "Posting status" line names the first reason, in the order the server checks them:

1. `Unattended, waiting: next posting window starts at HH:MM (zone).` (or `... at HH:MM tomorrow (zone).`)
2. `Unattended, waiting: today's daily limits are reached ...`
3. `Unattended, waiting: N listings in the last hour (at most C an hour); the next can start after HH:MM.`
4. `Unattended, waiting: spacing, next listing after HH:MM.` (or `... HH:MM tomorrow.`)

The status line only describes. The server's unattended admission decides, and it refuses with the same reasons:

- `PILOT_OUTSIDE_ACTIVE_HOURS`
- `PILOT_DAILY_LIMIT`
- `PILOT_HOURLY_LIMIT`
- `PILOT_MIN_GAP`
- `PILOT_KIND_NOT_ALLOWED`

These refusals have plain words on the dashboard.
