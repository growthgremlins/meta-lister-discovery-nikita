# CI on GitHub Actions

Owner decision, 2026-12-07 (#378): Actions must fit inside the **3,000 minutes a month** that the Team plan includes,
at the lowest cost. We don't need the Linux tests for everything. Every pull request gets one cheap required check. The
full Linux tests and the VM rehearsal run only when someone asks for them.

Why: on 2026-12-07 at 19:49Z the org reached its $100 December spending limit after 19,667 minutes in 7 days, and
every job stopped. Measured over all 489 December runs: checkpoint pushes to draft pull requests used about 42%. Runs
cancelled by a newer push had already used about 43%. The 13-job layout of 2026-12-04 cost about 87 billed minutes a
run (each job installed the packages and Chromium again, and GitHub rounds every job up to a whole minute).

All of it runs against testmarket and fake Facebook pages we own: a green run says nothing about Facebook Marketplace.

## What runs, and when

| Workflow | Starts | What it runs | Cost |
|---|---|---|---|
| `CI` (`.github/workflows/ci.yml`), check **`CI result`**, required on `main` | a pull request opened or reopened ready, marked ready for review, or given new commits while ready; by hand | repo checks, `npm run typecheck`, `npm run build`, the AI Training checks. When only `.md` files changed: the repo checks only | about 2 to 3 min a run (1 when only Markdown) |
| `Full Linux tests` (`.github/workflows/full-tests.yml`), not required | the `full-ci` label added to a pull request; by hand | unit, Postgres and e2e suites and the headed measure smoke, one job per suite | about 70 min a run |
| `VM rehearsal` (`.github/workflows/vm-rehearsal.yml`), not required | the `full-ci` label added to a pull request that touches the box install paths (below); by hand | the install, upgrade and rollback rehearsal | about 10 to 12 min a run |

Nothing runs on a push, on a draft pull request or on `main` after a merge. A checkpoint push costs nothing. Adding
`full-ci` starts both opt-in workflows once; to run them again after new commits, remove the label and add it again,
or start them by hand. Every other label also starts the two label workflows, but their jobs are skipped (no cost),
and the label name is part of their concurrency group, so `status:needs-review` never cancels a full run.

Three things to know:
- **A skipped `CI result` counts as passed.** GitHub treats a skipped required check as success. On a draft that is
  harmless (a draft can't be merged). If a ready pull request ever shows `CI result` as skipped (a draft-time run that
  GitHub handled after the "ready" one), don't merge it: start the check by hand with `gh workflow run CI --ref
  <branch>`.
- **Read a full run's result from the run list.** A later label adds skipped runs of the label workflows on the same
  commit, and the pull request page may then show those instead of an earlier red full run:
  `gh run list --workflow "Full Linux tests" --branch <branch>`.
- **No npm cache from `main`.** Nothing runs on `main`, so each pull request builds its own npm cache: its first run
  after a `package-lock.json` change installs from the registry, about a minute more.

**When to ask for the full Linux tests:** a change to the box (the worker, `ops/`, the browser runtime, profile locks,
anything Linux-only that a Windows PC skips), and the commit a box release is built from (`docs/ops/PILOT_RELEASE.md`).
Cloud and dashboard changes don't need them: run the test files for the area on your own machine
(`npx vitest run test/<prefix>`). Every release still runs `npm run test:ci` before it is installed.

The required check has no path filter: a required check that a filter skipped would leave a pull request waiting
forever. On a draft the job is skipped; a draft can't be merged, and "ready for review" starts the real run. A newer
push to a pull request cancels its older run.

Every job runs on its own GitHub `ubuntu-24.04` machine (2 CPUs, 8 GB of memory for private repositories) with Node
22.17.1.

| Job | What it runs | Limit |
|---|---|---|
| `CI result` | `node scripts/dev/check-repo.mjs`; then, unless only Markdown changed, `npm ci`, `npm run typecheck`, `npm run build` and `ai-training/` (its own `npm ci --omit=dev --ignore-scripts`, `npm run typecheck` and `npm test`; no network, no API key, no model) | 10 min |
| `Unit tests` | `npm run test:unit` on PGlite with Chromium, with `DREIDAS_REQUIRE_PRIVILEGED_TESTS=1`: the root-provisioned lock tests must run (the runner has passwordless sudo), never skip | 60 min |
| `Postgres tests` | `npm run test:pg`: the `test/cloud.*` files again on real Postgres 18.6, a service container that exists only for that job | 20 min |
| `E2E tests and measure smoke` | `npm run test:e2e` on PGlite, under `umask 0002` on a group-writable checkout (as on the G10, W2h), with `DREIDAS_REQUIRE_PRIVILEGED_TESTS=1` and `DREIDAS_REQUIRE_SYSTEMD_TESTS=1` (the lock-anchor socket units under the runner's real systemd, the headed tests under real Xvfb); then `npm run build` and the headed measure-script smoke (`scripts/measure-headed-browser.mjs`; it checks the harness runs, not the thresholds) | 50 min |

When a full-test job fails, its `evidence/runs/` folder and the worker's `data/worker/evidence/` folder (what a
Store-UI check recorded when it refused) are attached to the run for 7 days. The test device's key file and the
browser profiles are left out.

### Shards

The full suites run one job per suite, without shards: shards finish sooner but each one installs the packages and
Chromium again, which costs minutes. Each suite runs its files one at a time (`vitest.config.ts`,
`fileParallelism: false`). Running files in parallel on one 2-CPU runner was tried (branches `ci/par-unit-1` to
`ci/par-unit-3`, runs 44600906344, 44609074113, 44616476930) and made timing tests fail.

`--shard=<n>/<count>` still works on your own machine. `test/setup/duration-shard.ts` splits the files by the measured
seconds per file in `test/setup/test-durations.json` (slowest file first, each to the shard with the least work so
far), so each file runs in exactly one shard. Refresh the list from a finished run with
`node scripts/ci/test-durations.mjs <run-id>`.

### Measured times

| | One job per suite | Sharded (runs 47473212654, 47474593743) |
|---|---|---|
| Unit | 26 to 30 min (runs 47438922086, 47468248591) | 6 to 10 min per shard of 4 |
| Postgres | 4 to 10 min | 3.5 to 5 min per shard of 2 |
| E2E | 18 to 23 min (`test/e2e.pilot-rehearsal.test.ts` alone takes about 7) | 8.5 to 10 min per shard of 3 |
| Typecheck and build | typecheck 25 s, about 1.5 to 2 min with the install | |

Runners differ in speed by up to about two times from run to run; the job limits leave that much room.

## The VM rehearsal

`.github/workflows/vm-rehearsal.yml` installs the release the G10 runs today with the real `ops/vm` scripts, signs in
two TEST sellers, installs this branch's release over it, enrolls a new seller, rolls back and forward twice, then
runs the headed variant. It installs system services, so it runs only on a throwaway GitHub runner (not on KVM, not on
the mini PC). It starts only when `full-ci` is added to a pull request that touches `ops/vm`, `ops/lib`,
`ops/testing`, `ops/release`, `src/ops`, `src/worker`, `src/infrastructure/runtime`, `src/shared`,
`src/cloud/services/enrollment.ts`, its test or itself, and when started by hand. It takes about 10 to 12 minutes
(runs 47468248609 and 47474593756, both green). It is not part of `CI result` and should not be a required check.

## Branch protection: the checks to require

Require one check: **`CI result`**. Since 2026-12-05 the `main` ruleset requires it (`ops/github/ruleset-main.json`).
Don't require the full Linux tests or the VM rehearsal: they run only when asked for, so a required one would leave
every other pull request waiting.

The org is on GitHub Team, so branch protection and rulesets are available. Switching them on is an owner decision.
This command makes `CI result` required on `main`, blocks force-pushes and deleting `main`, and requires no human
review. `enforce_admins` is false, so the admins (the founders) keep their bypass; protection here is against
accidental AI changes.

```bash
gh api --method PUT repos/DREIDAS/meta-lister-platform/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "checks": [{ "context": "CI result", "app_id": 15368 }] },
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

`app_id` 15368 is GitHub Actions (`gh api apps/github-actions --jq .id`). With `"strict": true`, a branch must
contain the latest `main` before it can merge, which can cost an extra run.

## Reading a red run

```bash
gh run list --workflow CI --limit 5                # newest runs and their ids
gh run view <run-id>                               # which job failed
gh run view <run-id> --log-failed                  # the log of the failed steps only
gh run download <run-id> --dir .tmp/ci-<run-id>    # the evidence of the failed jobs
```

Failed tests are also marked on the run page and on the pull request. Vitest adds these notes by itself.

The raw log keeps vitest's colour codes, so a plain search can miss lines. `gh run view --log` prints them as the
literal text `^[[32m` rather than as the escape byte (seen on 2026-11-06), so remove both forms first, for example:
`gh run view <run-id> --log | sed -e 's/\x1b\[[0-9;]*m//g' -e 's/\^\[\[[0-9;]*m//g' | grep -E "Test Files|Tests +[0-9]"`

| Red job | Look first at |
|---|---|
| any job, at `npm ci` | `package-lock.json` no longer matches `package.json`: run `npm install` and commit both |
| CI result, at Type-check or Production build | letter case: Linux file names are case-sensitive, so an import that differs in case from the file name passes on Windows and fails here; or something only the build settings show (`tsconfig.build.json`) |
| a full-test job, at "Install Chromium" | a download problem at GitHub or Ubuntu: rerun the failed jobs once |
| Unit tests | the file named in the log; run it on your machine with `npx vitest run test/<file>.test.ts` |
| Postgres tests | a difference between PGlite and real Postgres, see the next table |
| E2E tests | `summary.md`, `events.jsonl`, `worker-*.log` and the screenshots in the downloaded evidence; `data/worker/evidence/*/report.json` for a Store-UI refusal |
| CI result, at the AI Training steps | run them yourself: `cd ai-training && npm run typecheck && npm test`; the suite is self-contained, so a failure reproduces on any machine |
| CI result, at check-repo | the message names the duplicate decision or migration number, or the missing path |

PGlite (used in tests) and real Postgres (used in production) differ in a few ways:

| Seen only on Postgres | Why | Fix |
|---|---|---|
| a count arrives as `"1"` instead of `1` | the `pg` driver returns `bigint` values such as `count(*)` as text; PGlite returns a number | cast in SQL: `count(*)::int` |
| photo bytes do not compare equal | `pg` returns a `Buffer`, PGlite a plain `Uint8Array` | wrap with `Buffer.from(...)` |
| a test hangs, then times out | PGlite has one connection; `pg` has a pool, so two queries really overlap. A query on `cloud.db` inside a `cloud.db.tx(...)` callback runs on another connection: it cannot see the transaction's rows and can wait on its locks | inside a transaction, always use the `tx` handle |

## Running the same checks on your own machine

- `npm run test:ci` runs the typecheck, the unit and e2e suites and the build in that order, on PGlite, one file at a
  time. It needs about 1.5 GB of free memory. On Windows the Linux-only tests (privileged, systemd, headed) skip: for
  those, add `full-ci` to the pull request.
- One part of a suite: `npm run test:unit -- --shard=2/4`.
- `npm run test:pg` needs `TEST_DATABASE_URL`. That is the admin URL of a throwaway Postgres 13 or newer on the same
  machine, for example `postgres://postgres:<password>@localhost:5432/postgres`. Every call of `openTestDb()` (once per
  cloud test file) gets its own new database, which is dropped again at the end. A server on any other host is
  refused. This PC has no Postgres or Docker, so for now those runs happen only in the full Linux tests.
- `cd ai-training && npm test` runs the AI Training tests (about 6 seconds). `npm run typecheck` there needs the root
  `npm ci` to have run once, because the package borrows the repository's TypeScript and `@types/node`.

## Rerunning

- Only the failed jobs of a run: `gh run rerun <run-id> --failed`
- The required check on a branch again without a new commit: `gh workflow run CI --ref <branch>`
- The full Linux tests: remove `full-ci` from the pull request and add it again, or
  `gh workflow run "Full Linux tests" --ref <branch>`
- The VM rehearsal: `gh workflow run "VM rehearsal" --ref <branch>`
- `gh workflow run` works only for a workflow file that is on `main`, the default branch.
- Don't rerun or start runs just to see green again: every run spends included minutes.
- A rerun that passes without any change is a flaky test: record it in the pull request or an issue. A test that fails
  only sometimes is a bug to find, not noise.

## Minutes budget

The DREIDAS organization is on **GitHub Team** (`gh api orgs/DREIDAS --jq .plan.name` prints `team`). Team includes
3,000 Linux minutes a month for private repositories; beyond that a Linux 2-core minute costs $0.006 and is billed up to
the spending limit the owner sets. At the limit every job stops (the run fails in about 3 seconds with 0 steps: "recent
account payments have failed or your spending limit needs to be increased"), and nothing can merge, because `CI result`
is required. GitHub rounds every job up to whole minutes. Sources:
https://docs.github.com/en/billing/concepts/product-billing/github-actions and
https://docs.github.com/en/billing/reference/actions-runner-pricing

What the month is spent on, by day and repository:
`gh api "/organizations/DREIDAS/settings/billing/usage?year=<yyyy>&month=<m>"` (the `Actions Linux` items).

| | Minutes | |
|---|---|---|
| `CI result` | about 2 to 3 per run (1 when only Markdown changed) | about 10 per pull request with a few pushes after "ready" |
| Full Linux tests | about 70 per run | ask for them only where Linux matters (above) |
| VM rehearsal | about 10 to 12 per run | |

At 100 pull requests a month, `CI result` is about 1,000 minutes, which leaves room for about 25 full runs inside the
3,000. December 1 to 7 (the old layout: every push to a pull request ran everything, 13 jobs a run) used 19,667
minutes, $100 beyond the included minutes.

Evidence uploads use the artifact storage of the plan. We upload only after a failure and keep it for 7 days.

## Keeping the pins current

Every action is pinned to a full commit SHA, with its release tag in a comment. The Postgres image is pinned to a
digest. To move an action to a newer release:

1. Pick a release that is at least 14 days old:
   `gh api repos/actions/checkout/releases --jq '.[] | "\(.tag_name) \(.published_at)"'`
2. Read its commit: `gh api repos/actions/checkout/git/ref/tags/<tag> --jq '.object.type + " " + .object.sha'`. If the
   type is `tag`, read the commit behind it: `gh api repos/actions/checkout/git/tags/<sha> --jq .object.sha`
3. Put the SHA and the new tag comment into every workflow file and job that uses the action (`ci.yml`,
   `full-tests.yml`, `vm-rehearsal.yml`). Then run `npx vitest run test/ci.workflow.test.ts`, which checks the format.

For Postgres, keep the major version that PGlite bundles (PGlite 0.5.11 bundles PostgreSQL 18.6). The pin is the
multi-platform index digest of `postgres:18.6-trixie` (16 platforms; Docker picks the right one), as recorded in
docker-library/repo-info commit `bcf8a92` on 2026-10-21. To move it:

1. List the commits of the tag's page that are at least 14 days old (put the date 14 days ago into `until=`), and
   take the newest one:
   `gh api "repos/docker-library/repo-info/commits?path=repos/postgres/remote/18.6-trixie.md&until=<date>T00:00:00Z&per_page=3" --jq '.[] | .sha + " " + .commit.committer.date'`
2. Copy the first `docker pull` line of the page at that commit (use the full commit id). That is the index digest,
   not one of the per-platform digests further down:
   `gh api "repos/docker-library/repo-info/contents/repos/postgres/remote/18.6-trixie.md?ref=<full-commit-id>" --jq .content | base64 -d | grep -m1 'docker pull'`
3. Put the digest into the `image:` line in `full-tests.yml`, and the short commit id and its date into the comment
   above it. Then run `npx vitest run test/ci.workflow.test.ts`.
