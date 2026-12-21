# Start here: a second developer and their Claude

For Founder B (GitHub `founder-b-gh`, co-founder and Dreidas admin, D76) and the Claude Code session on Founder B's computer.
Founder A (`founder-a-gh`) develops at the same time from another computer. Everything you need is in this repo and on
GitHub; nothing depends on anyone's chat history or Claude memory. This page points to the pages that hold the facts.
Where a linked page, the code or GitHub says something different, they win. Checked against `main` at cabe2f6 on
2026-12-05.

## 1. Set up your computer (once, about 20 minutes)

1. Install Node.js 22 (`>=22.13 <23`; CI uses 22.17.1), git, the GitHub CLI (`gh`) and Claude Code. Docker is only
   needed for `npm run test:pg`.
2. `gh auth login` (GitHub.com, HTTPS, signed in as `founder-b-gh`). Set `git config --global user.name` and
   `user.email`.
3. Clone and check:

   ```bash
   git clone https://github.com/DREIDAS/meta-lister-platform.git
   cd meta-lister-platform                  # stays on main, the default branch
   npm ci
   node .claude/hooks/install-git-hooks.mjs # the pre-push hook that refuses pushes to main
   node scripts/dev/task.mjs doctor         # every line OK
   npm run typecheck                        # no output means clean
   npx vitest run test/testmarket.test.ts test/shared.crypto.test.ts   # "Test Files  2 passed"
   ```

4. Start `claude` in that folder and accept the workspace-trust prompt. That loads the project hooks
   (`.claude/settings.json`), and they are what stops an AI that has your admin rights from pushing to `main`, merging
   or deploying. Keep permission prompts on (default or auto mode, never "bypass permissions") whenever the computer can
   reach a production host.
5. Give Claude the onboarding prompt in section 12.

Operating-system notes, Chromium for the e2e tests and Postgres for `test:pg` are in `docs/dev/SETUP.md`. As of
2026-12-05 this was checked from a fresh clone on Founder A's PC: `doctor` passes once the hook is installed, and
`test/devflow.task.test.ts`, `test/devflow.hooks.test.ts` and `test/devflow.session-hooks.test.ts` pass (340 tests).
The same check on a second computer with a second account is issue #334 (section 11).

## 2. What the product does

Meta Lister (by Dreidas) lists a car dealership's vehicles on Facebook Marketplace from each salesperson's own account,
reads the buyers' messages and answers them, aiming for a booked visit. Staff set up dealerships and handle exceptions
on the dashboard; routine posting and replying need no staff. The pilot runs on real Facebook accounts at the Pilot Dealer
Toyota of Fairview dealership (D47). Read: `README.md`, then "What the product is for" in `AGENTS.md`.

## 3. How the system works

A central cloud (`src/cloud/`: device API, staff API, server-rendered dashboard, background loops, PGlite database)
coordinates every dealership. A box (a G10 mini PC) at each dealership runs one Ubuntu VM. In the VM, the worker
(`src/worker/`) keeps one persistent Chromium profile per salesperson and drives the pinned extension build there, and
the inventory agent (`src/inventory-agent/`) reads the dealer website. The box only connects out to the cloud, through
a versioned command envelope (`src/shared/protocol.ts`). Every job is recorded once and written to the box's SQLite
journal before it acts. An outcome the box cannot confirm becomes UNKNOWN and is never blindly retried.

Read `docs/ARCHITECTURE.md` (one page with a diagram), then the page for the part you change in `docs/subsystems/`
(cloud, worker, inventory, shared, testmarket, infrastructure, ops, extension, ai-training, devflow). Each page lists
its files, tests, invariants and known gotchas.

## 4. What runs in production

`docs/ops/DEPLOYMENT.md` is the record: the exact commit on each host, how it was checked, release, rollback and
backups. On 2026-12-05:

- **Cloud** a1e29d4 on cloudhost (Docker). **Pilot Dealer box** worker fb3c0ee, which reads the inbox through the Messenger
  pop-up (D70). **Home test box** worker a1e29d4. **Extension** Store UI build 1.3.0. Netlify forwards `/admin` to the
  cloud.
- The Pilot Dealer dealership was turned on at 02:31Z on 2026-12-05, with the inbox read through the pop-up. The first
  automatic reply went out live through it (the last entries of `00_COMMAND_CENTER/BUILD_LOG.md`).
- `main` is ahead of production. For example, the long-conversation fix (#328) is merged but not installed. Merging
  deploys nothing, and no host pulls from GitHub.

## 5. Built, but not verified live (or known broken)

Say where every result came from: testmarket, the fake-Facebook fixtures, or a live account (`AGENTS.md`). Many
`docs/ops/` pages still open with "testmarket only" or "NOT RUN" from before D47. Today's open gaps:

- Cloud rollback has never run on a real host; the only restore drill was on Windows on 2026-11-09 (#312).
- Backups sit on the same disk as the live data (#307). The cloudhost disk was set to fill around 2026-12-08 (#314;
  the first step was applied, and the repo side is PR #331). The cloud database grows about 450 MB a day (#333).
- Listings the box created carry no VIN or stock number, so the pinned Store refuses them. Retire and reconcile matching
  is unchecked (#323, production-critical).
- Inbox: two of four live conversations were left out as `history_incomplete`. The fix in `main` (#328) is NOT
  VERIFIED LIVE. Diagnostics are in PR #332.
- An intermittent step in the pilot-listing rehearsal (#327). Box capacity for 7 to 9 accounts was never measured
  (#301). Production runs PGlite; real Postgres is tested only in CI.
- The task runner is stopped. PR #338 (#311) moves it to pull requests into `main`; it stays stopped until a founder
  starts it. The distributed-inventory design (D50) is a draft spec only (PR #245).

The full list: open issues labelled `production-critical` and `type:follow-up`.

## 6. How the repositories depend on each other

This repo holds everything that runs on the cloud and the boxes. `DREIDAS/dreidas-market-lister` is the Chrome
extension: two builds are pinned in `ops/release/release-blocks.ts` and vendored byte-exact in
`test/fixtures/extensions/` (tags `store-ui-v1.3.0-0d14a5c` and `bridge-v1.4.3-0c37f10` there). `DREIDAS/dreidas-app`
(app.dreidas.example and its Supabase project) is called by the extension inside the box browser; this repo has no code
for it. The other DREIDAS repos are not used. External services and hosts: `docs/DEPENDENCIES.md`.

## 7. The task tool, skills and subagents

- **Lifecycle:** `CONTRIBUTING.md`. One GitHub issue per task; `node scripts/dev/task.mjs start <issue#> --paths "..."`
  claims it and makes the branch `task/<n>-<slug>`, a worktree under `.worktrees/` and a draft PR. Then `checkpoint`
  every 10 to 15 minutes, `sync` to merge the latest `main`, `finish` to mark the PR ready. `recover <issue#>`
  continues a task on another computer or after a crash. `node scripts/dev/task.mjs help` lists every command.
- **Skills** (`CLAUDE.md`): `/start-task`, `/checkpoint`, `/sync`, `/finish-task`, `/recover`, `/task-handoff`,
  `/review-task <PR>`, `/owner-report`.
- **Subagents** (`.claude/agents/`): `builder`, `reviewer` and `qa` (both read-only, enforced by the guard), `ops`,
  `coordinator`. Give a subagent the subsystem page and the files it needs, not the whole tree. Use `/review-task` for an
  independent review before asking a founder to merge.
- **Memory:** a Claude's memory stays on its own computer. Anything the other developer's Claude must know goes into
  the repo: `docs/dev/LESSONS.md`, a decision file in `docs/decisions/`, or the subsystem page.
- **The task runner** (supervisor) is optional and stopped. Ordinary development never needs it. With PR #338 (#311)
  it takes the issues labelled `runner` that a founder queues, claims them the way `task.mjs start` does, and opens one
  pull request per issue into `main` for a founder to merge; it never merges or deploys. Starting and watching it:
  `docs/dev/SUPERVISOR_OPERATOR.md`.

## 8. Working in parallel without overlap

- GitHub is the only coordination. Before you start: `node scripts/dev/task.mjs status` (every open PR and every claim,
  from both computers). Pick an issue nobody is assigned to. Claim it before writing code.
- One writer per branch. Never commit to another person's branch, never push to `main`, never rebase or force-push a
  pushed branch. Founder A's PC runs several Claude sessions under `founder-a-gh`; treat every PR from that account as
  Founder A's.
- Shared interfaces (`src/shared/**`, migrations, `package.json` and its lock file, `.github/**`, `.claude/**`,
  `ops/release/**`): name them on the `interfaces:` line of the Scope block, run `task.mjs overlap`, and comment on the
  other PR. Migration and decision numbers: take the next free one after fetching; `check-repo` in CI catches a clash,
  and the PR that merges later renumbers.
- Push often. A claim with no push for 24 hours is stale; after 72 hours anyone may take it over after commenting.
- Known gap until #311 lands: two `task.mjs start` calls on the same issue within seconds can both pass the check, so
  look at `status` first.

## 9. Inspecting production safely

- **The dashboard first.** You are a Dreidas admin. Everything an operator does is on the dashboard (D53, D75):
  `docs/ops/OPERATOR_GUIDE.md`, and `docs/ops/PUBLIC_DASHBOARD.md` for the address. Pausing a dealership there is the
  safe stop. Resuming can start queued jobs at once (`docs/dev/LESSONS.md`, lesson 3).
- **Hosts, read-only.** You have `founder-b` logins with sudo on the Pilot Dealer worker VM and G10 host, and docker rights on
  cloudhost (BUILD_LOG 2026-11-29, doc-27; reaching cloudhost goes through the VM). Read only, for example
  `docker ps`, `df -h`, `readlink /opt/meta-lister-platform/current`, `journalctl -u meta-lister-worker --since "1 hour ago"`.
  The pilot folder on cloudhost is in the `opsuser` user's home.
- **Never from a Claude session** unless you asked for that exact action in that session: restart or stop a container or
  service, edit an env file, run an upgrade, install, rollback, restore or backup script, touch a data folder, or change
  Tailscale. The guard refuses deploy-named scripts, but **not** arbitrary `ssh` commands, so those logins give a
  session full control of production.
- **Live Facebook accounts:** never drive a salesperson's browser or inbox from a dev session; fast inbox reads got the
  pilot account blocked twice (lesson 1). Before any bulk run of a paid model: estimate, ask, cap (lesson 2). Secrets
  never leave the host; write them as `<REDACTED:NAME>`.
- When something is broken: `docs/ops/RESCUE.md`.

## 10. Testing, review, merge, deploy

- **Test** test-first against owned harnesses: testmarket and the fake-Facebook pages in `test/fixtures/facebook-fake/`,
  never the real facebook.com (lesson 10). Locally: `npm run typecheck` and the files for your area
  (`npx vitest run test/<prefix>`). The full `npm run test:unit` takes tens of minutes. CI runs only a cheap check on
  each ready PR; the `full-ci` label adds the full Linux tests (#378).
- **CI** (`docs/ops/CI.md`): the `CI result` check is required on `main` and was green on cabe2f6 (2026-12-05).
- **Review:** `task.mjs finish` marks the PR ready. A founder reviews; `/review-task` gives an AI review first. Paths in
  `.github/CODEOWNERS` (ops, CI, hooks, migrations) need a code-owner approval, and GitHub does not let an author
  approve their own PR. So Founder A approves yours there and you approve his, or the founder merging uses the admin bypass
  (open decision #335).
- **Merge:** only a founder, in GitHub. Agents never merge; the guard refuses `gh pr merge`. GitHub deletes the branch,
  and `task.mjs cleanup` removes the worktree.
- **Deploy:** `docs/ops/DEPLOYMENT.md` ("Release procedure", "Rollback", "Who may deploy"). You may build, deploy and
  roll back on your own (D86); a Claude session never deploys by itself, and the guard leaves those commands to you.
  The access you still lack (the cloudhost pilot folder, box 2, Netlify) is #339. Record each deploy in `docs/ops/DEPLOYMENT.md` in a PR.

## 11. Priorities, decisions, known bugs

- **How we work (owner, 2026-12-05):** progressive, production-driven engineering. Run the system, find real problems,
  fix them, verify the improvement live. Don't spend days polishing simulated systems.
- **Priorities:** there is no separate roadmap file. Open issues labelled `production-critical` come first, then
  `type:follow-up`. Current work: `task.mjs status`.
- **Open owner decisions:** issues labelled `type:owner-decision` (#295 to #305, #335). Claude does not decide them.
- **Recorded decisions:** `docs/decisions/README.md` (a newer decision wins) and `docs/decisions/standing-rules.md`.
- **Known bugs and past failures:** `docs/dev/LESSONS.md` (25 lessons), and "Known gotchas" on each subsystem page.
- **Your first task, issue #334:** claim one small issue with `task.mjs start` while Founder A has one open. Check that
  `task.mjs status` on each computer shows the other's claim, finish it, and get the PR merged into `main`.

## 12. The onboarding prompt for Claude on Founder B's computer

```text
You are my engineering assistant in DREIDAS/meta-lister-platform, on my own computer. I am Founder B (GitHub
founder-b-gh), co-founder of Dreidas and a Dreidas admin. Founder A (founder-a-gh) develops in parallel from his own
computer; GitHub is the only thing we share.

1. Read docs/dev/DEVELOPER_START_HERE.md, then docs/ARCHITECTURE.md and CONTRIBUTING.md. AGENTS.md is already loaded
   through CLAUDE.md. Read other pages only when a task needs them.
2. Check my setup: run `node scripts/dev/task.mjs doctor` and help me fix any FAIL line. Confirm this clone is on main
   or a task branch made from main, and that the pre-push hook is installed.
3. Run `node scripts/dev/task.mjs status` and tell me what is in progress and who owns it.
4. In about 10 lines: what the product does, what runs in production and at which commits (docs/ops/DEPLOYMENT.md),
   and the open issues labelled production-critical.
5. Propose one small, unclaimed issue for the two-computer proof (issue #334). Wait for my choice before claiming it.

Rules: claim work with task.mjs start; never touch another person's branch, push to main or merge. Production hosts
and live Facebook accounts are read-only for you unless I ask for one specific action in this session. Deploys follow
docs/ops/DEPLOYMENT.md, and I run the deploy commands myself (decision D86). Anything Founder A's Claude or a later session must
know goes into the repo, not your memory.
```

## 13. Historical: don't follow these as instructions

`docs/README.md` ("Folders: current or historical") has the full table. Treat these as records, not instructions:
`00_COMMAND_CENTER/` (including its build log, project state and session protocol), `docs/history/`, `docs/plans/`,
`docs/superpowers/`, `docs/deepseek-handoff/`, `docs/HANDOFF_SOURCE.md` and `docs/dev/AGENT_WORKFLOW.md`. The same goes for one-run records in `docs/ops/` (`docs/ops/CYCLE2_HEADED_RUNBOOK.md`,
`docs/ops/CYCLE2_OPS_HANDOFF.md`, `docs/ops/G10_DAY1_RUNBOOK.md`, `docs/ops/DEMO_RUNBOOK.md`,
`docs/ops/PILOT_REHEARSAL.md`) and any text that says to branch from
`staging/program`, `dev/m0-lean-slice` or `consolidation/candidate` (all deleted; D83), or that results are "testmarket
only" (D47).
