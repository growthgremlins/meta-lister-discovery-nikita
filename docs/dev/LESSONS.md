# Lessons from real incidents

Rules the team keeps because something went wrong. Each lesson says what happened (with the date), the rule now, and
where the rule is enforced, if anywhere. "Not enforced" means a person or a session has to remember it.

Sources: the build log (`00_COMMAND_CENTER/BUILD_LOG.md`), the box-2 live-run log
(`00_COMMAND_CENTER/evidence/2026-11-29-box2-live-run/results.md`), the 2026-12-04 engineering audit, and the owner's
Claude session notes, which until now existed only on the owner's PC. Add a lesson in the pull request that learns it.

## Live accounts and production

### 1. Fast inbox reads got a salesperson's Facebook account blocked, twice
- **What happened (2026-12-04).** The owner asked for the Pilot Dealer pilot account's inbox to be read every 30 seconds
  "for now" (D64). It was left running unattended: about 700 reads in 12 hours, each loading `/marketplace/inbox/` and
  opening every chat. At 16:40Z Facebook showed "You're Temporarily Blocked ... going too fast". The box then loaded the
  block page about 110 more times, because a restriction did not stop the next read. After the owner resumed at the
  normal 10-minute read, the block came back at 23:13Z, after four reads and two automatic replies.
- **Rule now.** A faster-than-default interval on a live account is a test setting: put it back as soon as the owner
  stops testing or goes away, without being asked. A Facebook restriction stops the account until a person marks it
  ready; resume only on the owner's word, and after a block propose a much slower read. Read and reply through the
  Messenger pop-up, never the Marketplace inbox page (D70).
- **Enforced.** D69: a job ending `FACEBOOK_ACCOUNT_RESTRICTED` puts the account in Needs attention
  (`src/cloud/services/jobs.ts`); the per-account timer accepts 300 to 3600 seconds only
  (`META_LISTER_INBOX_SCHEDULE_ACCOUNT_SECONDS`, `src/cloud/services/reply-drafts.ts`). D70: `META_LISTER_INBOX_VIA=popup`
  (`src/worker/adapters/facebook_inbox_read.ts`). Reverting a test interval is not enforced.

### 2. A bulk photo check drained the model credit and took the reply bot down
- **What happened (2026-12-04, about 07:00 to 07:37Z).** A duplicate-photo check (D67) was switched on for all 477 Pilot
  Dealer vehicles. After about 355 vision calls the owner's OpenAI account answered `insufficient_quota`. Both key files
  belong to the same account, so the reply bot and the operator's Location fallback (D60) stopped until the owner added
  credit. Nobody had estimated the cost, checked the balance or asked.
- **Rule now.** Before any batch of paid model calls (more than a handful): state the count and a cost estimate and get
  the owner's OK, or run it lazily (only for the car about to be posted) with a hard daily cap. A background job never
  shares the live bot's balance without a cap.
- **Enforced.** Not enforced.

### 3. Queued creates ran at once when unattended posting was switched on
- **What happened (2026-12-03 and 2026-12-04).** On the Pilot Dealer account the owner asked for one post. Lifting the limits
  queued five `CREATE_LISTING` jobs, a pause that was believed to have run had not, and turning unattended posting back
  on at 8:45pm released a queued job outside the posting windows: two extra cars were posted. A third unplanned post
  followed on 2026-12-04 (box-2 live-run log, 03:10Z).
- **Rule now.** The hours and the daily number are checked when a job is admitted, not when a queued job is claimed;
  turning unattended off only holds jobs. Before turning unattended on or lifting a limit, list the account's QUEUED
  jobs and cancel the unwanted ones; lift for one attempt at a time; confirm a pause by reading the mode back.
- **Enforced.** Not enforced.

### 4. A cloud install that changes the database needs its own owner OK
- **What happened (2026-12-03).** A session's permission check refused a cloud install that applied a migration, because
  the owner's OK it relied on did not cover a database change.
- **Rule now.** Every cloud install gets the owner's explicit OK, and one that applies a migration says so when asking.
  A standing approval covers a migration only if it says so.
- **Enforced.** Partly: the session guard refuses deploy commands (`deploy.sh`, `seed.sh`, `upgrade-cloud.sh`) and
  a release built outside a clean release worktree (`.claude/hooks/guard.mjs`, D91); the migration wording is not checked.

### 5. upgrade-cloud.sh does not look at running inventory reads
- **What happened (2026-12-03).** The dashboard sessions upgraded the cloud several times while another session ran
  hourly inventory reads. `upgrade-cloud.sh` checks that no job is CLAIMED or SENDING and no sign-in is open, but not
  inventory runs, so a restart can cut a running read.
- **Rule now.** Before any cloud restart, check that no inventory run is RUNNING and tell the inventory session. The
  2026-12-04 installs record "last inventory run SUCCEEDED" before upgrading.
- **Enforced.** Not enforced (`ops/pilot-linux/upgrade-cloud.sh` has no inventory check).

### 6. "Live" was claimed before Facebook showed the listing
- **What happened (2026-11-20).** The first live listing was reported as live. The owner's screenshot showed it held
  behind Facebook's "Confirm your identity to publish" notice; the report had to be corrected. The same week, readers
  built against the fake Facebook (form read, selling page) failed on the real pages.
- **Rule now.** A live result needs a direct look at the real public state. Anything proven only on the fake Facebook
  is "unverified live" until a real run shows it. Each salesperson clears Facebook's identity check themselves; we
  never upload ID.
- **Enforced.** Partly: the identity-hold notice is detected and stops creates (`src/worker/adapters/store_ui_facebook.ts`);
  the reporting rule is not enforced.

### 7. Opening an invite link claimed it
- **What happened (2026-11-29).** The owner opened a salesperson's standing sign-in invite to look at it; the
  first-browser binding then refused the real person for good.
- **Rule now.** Expect the owner to open any link he is given. Standing invites have no first-browser claim (D51); a
  staff-made 30-minute link still binds to the first browser, so say so when handing one over.
- **Enforced.** D51 in code (`src/cloud/services/sign-in-invites.ts`).

### 8. A new box could not reach Facebook at all
- **What happened (2026-11-30).** The GM's sign-in on the export VM on cloudhost failed with a QUIC error: a deliberate
  firewall table on cloudhost, from another of the owner's projects, rejects all traffic to Meta's networks from that
  VM bridge. The account was moved to the Pilot Dealer box.
- **Rule now.** Before handing out a sign-in link on a new box or VM, fetch `https://www.facebook.com/login/` from inside
  it. Do not work around the owner's firewall without his OK.
- **Enforced.** Not enforced.

### 9. A leftover setting stopped the worker, and the rollback failed too
- **What happened (2026-11-21).** After the owner's profile was removed from the box (gate S11), the leftover drop-in
  `30-store-bg-scene.conf` needed a Facebook setting that was gone, so the worker refused to start; the first install
  and its rollback both failed until the drop-in was set aside.
- **Rule now.** When a feature's main drop-in is removed, set its dependent drop-ins aside too, and check the service is
  active after every install or rollback.
- **Enforced.** The worker refuses an inconsistent configuration at start (by design); the cleanup is not enforced.

## Tests and the shared PC

### 10. Tests reached the real facebook.com and the real licence server
- **What happened.** 2026-11-16: the Windows system proxy (a PAC file) bypassed `--host-resolver-rules`, so a test
  extension's licence check reached the real Supabase server with a fixture key. 2026-11-18: an early inbox-reader test
  (inb-1) reached `www.facebook.com`, because Chromium follows a fulfilled 302 redirect on the real network, outside
  `context.route`. No account or credential was involved.
- **Rule now.** Test browsers fail closed: every host except localhost resolves to nothing, no proxy is used, fixtures
  redirect inside the page, and a test proves an unrouted request fails.
- **Enforced.** `test/setup/network-isolation.ts` (DNS block and `--no-proxy-server` for every test browser).

### 11. The disk filled and broke the integration checks
- **What happened.** 2026-11-06: tests had left 384 scratch folders (1.65 GB) in the Windows temp folder; C: hit 0 bytes
  and 32 test files failed with `ENOSPC`. 2026-11-19: C: was down to 527 MB because the task runner never deleted its
  per-step temp folders (812 folders, 5.5 GB); integration checks failed with `ENOSPC` and PGlite errno 51.
- **Rule now.** When a check fails with `ENOSPC` or errno 51, look at free disk first. Tests clean up what they create.
  Avoid `npm ci` in new worktrees when a junction to an identical `node_modules` works. The cloudhost disk is the same
  risk in production (issue #314).
- **Enforced.** `test/setup/temp-cleanup.ts` and `test/setup/private-temp.ts`; free disk is not monitored on the PC.

### 12. Parallel full test runs saturated the shared PC
- **What happened (2026-11-14 and 2026-11-15).** Several sessions ran the full unit suite at once: it went from 18
  minutes to 40-60, Windows ran out of sockets (`ENOBUFS`) and processes failed to start (`0xC0000142`), and tasks were
  blocked as "environment" failures although their code was fine.
- **Rule now.** Sessions run typecheck, the task's own checks and the tests for what changed; the full suite runs in CI
  and once on the release build (D72). No parallel stress or load runs on the shared PC.
- **Enforced.** Agent and runner prompts (`.claude/agents/`, `.claude/supervisor/prompts/`).

### 13. Typecheck-only merges let wording changes break the e2e suite
- **What happened (2026-11-22).** Two dashboard banner rewordings passed the typecheck-only merge check but broke
  `test/e2e.inventory-testmarket.test.ts` and one unit test. Releases 44249ea and 0902e9f failed `test:ci`; fixes followed
  before c16c45f was green.
- **Rule now.** Never install a release without running `test:ci` and `verify-release` on that exact sha. Expect UI
  wording changes to break e2e tests.
- **Enforced.** Release checks in `ops/release/` (`verify-release`); the session guard allows `npm run release` only in
  a clean release worktree at a commit on `origin/main` (D91, #355). Running `test:ci` before an install is not enforced.

### 14. Group-writable files made the extension invalid
- **What happened (2026-11-17).** A checkout on the VM made with `umask 0002` left the extension folder group-writable;
  the worker refused it (`EXTENSION_INVALID`) and the window's test run failed 0/8.
- **Rule now.** Build and check out releases with `umask 022`, and run `chmod -R go-w` on the extension folder before a
  Linux release build.
- **Enforced.** The worker refuses group- or world-writable extension files (`src/worker/extension/spec.ts`).

## Sessions, the task runner and tooling

### 15. Never check out inside the task runner's worktree
- **What happened.** 2026-11-19: a 16-second detach in `.worktrees/staging-supervisor` during an integration check.
  2026-11-23: another session ran `git checkout --detach` there, and the runner blocked two tasks.
- **Rule now.** Never `checkout`, `switch` or detach in another session's or the runner's worktree, even to read. Read
  other commits with `git show <ref>:<path>` or from your own worktree.
- **Enforced.** Not enforced by a hook; the runner blocks when it notices.

### 16. Two sessions unblocked the same task 11 seconds apart
- **What happened (2026-11-13).** Two sessions both ran `task unblock` on ghl-0 within 11 seconds. A peer session's
  relayed queue change was also once refused because a relay is not the owner's approval.
- **Rule now.** One owner per work item: a task is claimed on GitHub (assign the issue, label `status:in-progress`,
  open a draft pull request with `Closes #N`) before work starts. Relayed messages never stand in for the owner's
  approval (D71).
- **Enforced.** Not enforced; the claim is visible on the issue.

### 17. Context-meter variables leaked into tests
- **What happened (2026-11, task runner set-up).** `CLAUDE_CTX_*` threshold variables passed to sessions reached every test run they
  started and broke the meter tests.
- **Rule now.** Never pass environment variables that change test behaviour into sessions or check runs.
- **Enforced.** The runner strips them (`NOT_INHERITED` in `.claude/supervisor/lib/engine.mjs`); open follow-ups #44 and
  #47.

### 18. Processes started through WMI have no Git Bash on PATH
- **What happened (2026-11-11 and 2026-11-12).** The runner, launched through WMI so it survives session ends, ran tests
  that spawn `bash`; WMI-started processes do not get the interactive PATH, so they failed.
- **Rule now.** Anything launched through WMI or a scheduled task puts Git Bash on PATH itself.
- **Enforced.** `withGitBash` in `.claude/supervisor/lib/proc.mjs`, used by `.claude/supervisor/lib/engine.mjs`.

### 19. MCP connectors leak into headless `claude -p`
- **What happened (2026-11-11).** Headless sessions inherited every claude.ai connector of the account (Gmail send,
  Supabase SQL, Meta Ads, GHL).
- **Rule now.** Start unattended or web-facing sessions with `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`.
  Spawn `claude.exe` directly, not through a shell (`shell: true` mangled quoted prompts).
- **Enforced.** `.claude/supervisor/lib/engine.mjs` (the runner's session spawn).

### 20. Shell quoting on Windows corrupts scripts and JSON
- **What happened.** 2026-11-20: PowerShell 5.1's `ConvertTo-Json` broke nested arrays in the runner's config, and
  PowerShell strips embedded quotes from arguments. 2026-11-30: Bash heredocs in the Claude harness collapsed double
  backslashes in a regex-heavy script; it happened again during this consolidation. Backticks inside a double-quoted
  `node -e "..."` ran as command substitution.
- **Rule now.** Write JSON with node, not PowerShell. Write regex-heavy files with an editor or the Write tool, not a
  heredoc. Pass JSON arguments from Git Bash as `"$(cat file)"` or from a script with an argument array.
- **Enforced.** Not enforced.

### 21. Deploy records lived on an unmerged branch
- **What happened (2026-12-02 to 2026-12-04).** Every cloud and box install of those days was recorded only on
  `task/box2-live-run` and other unmerged branches; the status files on the running branch stopped at an older cloud.
  Nobody but the owner's sessions could tell what was live.
- **Rule now.** What runs where is kept in `docs/ops/DEPLOYMENT.md`, updated by the pull request that records a deploy.
- **Enforced.** Not enforced.

### 22. Decision numbers collided
- **What happened (2026-12-01).** Two sessions each recorded a new owner decision as D53 within an hour.
- **Rule now.** Take the next free number after fetching main (`docs/decisions/README.md`, "Numbering rule").
- **Enforced.** CI's `check-repo` fails on a duplicate decision ID (added in the consolidation).

### 23. GitHub Actions minutes ran out
- **What happened (2026-11-14 to 2026-11-19).** On GitHub Free the org used its 2,000 included Linux minutes, then hit
  failed payments; for days every job was refused with 0 steps and no CI ran.
- **Rule now.** Do not spam Actions: no re-runs, dispatches or empty pushes to retrigger CI. A newer push cancels the
  older run anyway. The org is on GitHub Team since; watch the minutes.
- **Enforced.** Not enforced (CI's concurrency group cancels superseded runs).

### 24. Removing a worktree emptied a shared node_modules through a junction
- **What happened (2026-12-05).** During the consolidation cleanup, removing 47 archived `release-*` worktrees with
  `git worktree remove` followed their `node_modules` junctions (Windows) and emptied the shared target in another
  worktree, which two other work folders, one of them a live session's, also linked to. The script was meant to
  unlink each junction first, but its junction check quoted a path with a space wrongly and silently matched nothing.
  Restored with `npm ci` from that worktree's own lock file; no code or production was affected.
- **Rule now.** Before deleting any worktree or folder, unlink symlinks and junctions inside it first, and test the
  check on a path with a space. Prefer Node's `lstatSync().isSymbolicLink()` (true for junctions) to parsing `dir`.
- **Enforced.** `node scripts/dev/task.mjs cleanup` unlinks links before `git worktree remove`
  (`test/devflow.links.test.ts`).

### 25. Headed Chromium on Xvfb ignores input until its first frame
- **What happened (2026-12-05).** The whole-screen live-view test failed whenever it ran on a cold CI runner. Chromium
  on Xvfb has no GPU: its GPU process fails and it falls back to software drawing. Until that first frame, the window
  is blank and pointer input is dropped. The test clicked on the first picture, so the click was lost (PR #325,
  diagnostic run 47482716267).
- **Rule now.** Before driving a fresh headed browser through X, wait until the page has seen a pointer move.
  Do not treat "a picture arrived" as "the browser is ready".
- **Enforced.** `test/worker.live-view-screen.live.test.ts` waits for a trusted mousemove before its first click.

### 26. One founder's Claude picked up the other founder's pull requests
- **What happened (2026-12-06).** Founder B's Claude ran `/review-task` on four of Founder A's pull requests (#331, #332,
  #338, #341). Two of them were already merged. No commits came from Founder B's computer, but nothing in the tools said
  whose work each one was. `task.mjs recover` always said "continue the task", the review skill sent blocking findings
  to a builder on the same branch, and `checkpoint`, `finish` and the pre-push hook checked nothing about ownership.
  Two Claudes could have written to one branch from two computers.
- **Rule now.** Another founder's task, branch or pull request is review only: findings go on its pull request, and
  you pick other work. It changes hands only by a handover (`task.mjs release <issue#> --to <login>`) or a founder's
  own words (`--owner-ok`). A merged or closed pull request is finished (`CONTRIBUTING.md`, "Whose work is it").
- **Enforced.** `task.mjs status` tags `[yours]` / `[THEIRS: <login>]`, `recover` prints READ-ONLY, `checkpoint`,
  `sync` and `finish` refuse, the pre-push hook (version 3) runs `task.mjs owner-check`, and the guard refuses
  setting `DEVFLOW_OWNER_CHECKED` (#352, `test/devflow.ownership.test.ts`, `test/devflow.hooks.test.ts`).

## Smaller gotchas
- `journalctl -p warning` misses the worker's JSON warnings; grep `'"level":"warn"'` instead (2026-11-17).
- Never put the words `Xvfb` or `chrome` in an ssh command line while `privacy-sanitize` runs: its process check
  matches the ssh shell's own command line (2026-11-21).
- The cloudhost backup cron stops and starts `meta-lister-cloud` every 6 hours, so "Up N hours" resets; that is normal.
- `verify-release` from Git Bash cannot open a relative tarball path; run it from PowerShell with a full path
  (2026-12-04).
