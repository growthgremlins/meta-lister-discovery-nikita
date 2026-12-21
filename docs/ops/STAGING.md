# Staging onboarding drill (dev PC only, testmarket only)

A throwaway copy of the whole system on your own PC, used to practise onboarding a dealership and recovering from
crashes before doing it for real (`docs/ops/DEALERSHIP_ONBOARDING.md`). It never touches the G10, the cloudhost, the
pilot cloud, Facebook or a real dealer website. Everything it lists goes to **testmarket only**, the project's own test
marketplace.

## What `up` starts

Every server listens on `127.0.0.1` on a random port:

- the cloud, with its database in a folder (file-backed PGlite in `<dir>/pglite`), so it can be restarted and keep its data
- testmarket (its data lives in memory), behind a small proxy the recovery drill uses to hold back an answer
- fixture dealer websites from `test/fixtures/dealer-sites/`: `ridgeline` (readable), `canvas-only`,
  `robots-blocked` and `challenge` (each of these three must be refused)
- a real worker, started once the drill has paired it with a one-time code

## Run it

Use two terminals, both in the repo folder. Run `npm ci` and `npx playwright install chromium` first.

```sh
# terminal 1: start the stack and leave it running (Ctrl+C stops it)
node --import tsx scripts/staging/staging.ts up --dir .tmp/staging

# terminal 2
node --import tsx scripts/staging/staging.ts drill   --dir .tmp/staging   # onboard the dealership (8 steps)
node --import tsx scripts/staging/staging.ts drill   --dir .tmp/staging   # again: "nothing changed"
node --import tsx scripts/staging/staging.ts recover --dir .tmp/staging   # crash and restart drill
node --import tsx scripts/staging/staging.ts status  --dir .tmp/staging   # addresses, processes, staff email
node --import tsx scripts/staging/staging.ts down    --dir .tmp/staging
```

`--dir` defaults to `dreidas-staging` in the temp folder; leave it out on every command to use that. `.tmp/` is
ignored by git. The folder holds secrets, the worker's device key and browser profiles, so `up` refuses a folder
inside the repository that git does not ignore. `up` also refuses a folder that holds other files. After `down`, it
also refuses the old staging folder, because testmarket's data is gone; use `up --reset` to wipe that folder. It only
wipes a folder that staging created.

## The onboarding drill

`drill` uses the staff tools wherever the pilot cloud has them: the admin API, the admin CLI
(`ops/tools/meta-lister-admin.mjs`) and the dashboard. Two steps cannot do that yet. The website probe (step 5) and
listing planning (step 7) go through the staging cloud's own control port (`scripts/staging/cloud.ts`, on `127.0.0.1`
with a random token), because the pilot cloud has no route for either. Sync (step 6) uses the staff route, but only
the staging cloud runs inventory sync; the pilot cloud answers `503 SYNC_NOT_RUNNING`. So steps 5–7 are practice for
the staging cloud only until all three are wired into `src/cloud/main.ts` (see `DEALERSHIP_ONBOARDING.md`).

The drill runs these steps in order, and prints one line per step: `DONE` when the step changed something,
`UNCHANGED` when there was nothing to do.

| # | Step | What it does |
|---|---|---|
| 1 | `dealership` | creates the tenant (admin API, its id kept in `<dir>/drill.json`), then the dealership in it (`add-dealership`). If the dealership call fails, the next run adds it to the same tenant and does not make a second one |
| 2 | `pair` | makes a one-time pairing code; the worker pairs with it, starts and reports in |
| 3 | `accounts` | makes two testmarket users and their accounts (`add-account`) |
| 4 | `signin` | remote sign-in: dashboard "Start sign-in", then clicks and keys in the screen viewer, as in `test/e2e.enrollment.test.ts`. No password or session leaves the worker |
| 5 | `source` | probes the website first (control port); creates the source only if the probe says `SUPPORTED`. A refusal names each hint by its text |
| 6 | `sync` | runs an inventory sync and waits for `SUCCEEDED` |
| 7 | `plan` | plans listings (control port), waits until the worker has posted them on testmarket, then plans again to record the finished plans (`N finished plans recorded`) |
| 8 | `diagnostics` | prints the support bundle (`diagnose`; it holds no secrets) |

With the default listing policy, a new account starts at one listing a day. The ridgeline site has 4 cars, so with
2 new accounts step 7 queues 2 listings and holds 2 (`NO_ELIGIBLE_ACCOUNT`, `ACCOUNT_AT_DAILY_LIMIT`). This is
intended.

Use `--steps pair,signin` to run only some steps; each step checks the ones before it. To see a refused website, use
`--site canvas-only` (or `robots-blocked`, `challenge`) on a stack whose drill has not reached step 5 yet.

A second run reports every step `UNCHANGED` and finishes with `Drill finished: nothing changed`. Nothing is created
twice: no tenant, pairing, account, source or listing.

## The recovery drill

Run `recover` after the onboarding drill. It has three parts:

1. The worker is killed hard while it polls, then restarted. It reconnects, an inbox sync is `VERIFIED`, and no
   listing job or testmarket listing is repeated.
2. The cloud is restarted on the same data folder. `migrations applied on restart: 0`, the earlier sync runs are
   still there, a new sync succeeds, and planning queues nothing new.
3. A listing is sent while testmarket's answer is held back, and the worker is killed. The job becomes `UNKNOWN`
   (`WORKER_RESTART_AFTER_POSSIBLE_SEND`). `reconcile` asks the worker to check whether the listing exists, and
   never sends it again. The job becomes `VERIFIED` with exactly one listing on testmarket.

## When something fails

Every failure prints three lines and exits with a non-zero code:

```
FAILED <step>
  What failed:  ...
  Likely cause: ...
  Next:         <the command to run>
```

The `Likely cause` depends on how the admin CLI exited: 1 means the cloud refused the request or could not be
reached, 2 means a bug in the staging tools (wrong arguments), 3 means the worker did not finish the job in time, and
4 means the job ended but not `VERIFIED` (the line names the job, its state and its `failure_reason`).

Logs: `<dir>/logs` (cloud, worker, testmarket). Secrets: `<dir>/stack.json` holds the staging admin password and the
control tokens. On Linux and macOS it is mode 600. On Windows it inherits the folder's access rules, so keep the folder
under your own user profile: the default temp folder, or `.tmp/` in your own clone. The tools remove these secrets
from what they print.

## Tests

`npx vitest run test/e2e.onboarding.test.ts` runs both drills end to end on a fresh stack. It also checks:

- the second run, including a planning pass with nothing left to record
- a dealership call that fails after the tenant was made: the re-run reuses that tenant
- a wrong staff password, the refused `canvas-only` site, an unknown step and the "no stack" message
- the message for each admin CLI exit code, and the probe hints printed as text
- the staging resolver: only `*.test` fixture names, all to `127.0.0.1`
- that `up` refuses a stack folder in the repository that git does not ignore

The test deletes its temp folders when it ends.
