# Discovery notes: how this copy differs from the source

This repository is a sanitized snapshot of the Meta Lister source repository, prepared for external engineering
review. This file records how it was made, what was left out and why, what was changed, and what was verified.

## Source snapshot

| | |
|---|---|
| Source | The Meta Lister platform repository, branch `main` |
| Commit | `81ee5f9de7de3a01b606fc88ca10c8382e01c560` (2026-12-15) |
| Method | `git archive` of that commit into a new folder, then sanitized, then committed as the first commit of a fresh Git history |
| Inherited history | None. No commit, branch, tag, pull request or issue from the source repository is included |

The source code, tests and tooling are the source repository's own. The few changes made for this copy are listed under
[Changes made for this copy](#changes-made-for-this-copy). No engineering problems were fixed and nothing was
refactored for this copy.

## Left out, and why

| Path in the source | Files | Why it is not here |
|---|---|---|
| `00_COMMAND_CENTER/` | 389 | Historical project records from the first weeks: build logs, project state, plans, business and expansion strategy, research notes and founder material |
| `docs/history/` | 15 | Frozen internal records, including an internal engineering audit and repository-reset and branch inventories |
| `docs/superpowers/` | 13 | Early internal execution plans |
| `docs/ai-training/evidence/` | 16 | Outputs of AI-training runs, built from conversation material |
| `docs/HANDOFF_SOURCE.md` | 1 | Where internal hand-off documents came from (personal file paths) |
| `docs/deepseek-handoff/PHASE1_RESULTS.md` | 1 | An internal results-and-remediation record |
| `docs/plans/BROWSER_CYCLES_INTEGRATION_PLAN.md` | 1 | An internal planning draft |
| `docs/specs/CYCLE2_DEEPSEEK_IMPLEMENTATION_PROMPT.md` | 1 | An internal prompt written for another AI agent |

Some documents and indexes still mention these paths (for example `docs/README.md`, `AGENTS.md`, `CLAUDE.md` and the
`.claude/` skills). Those links lead nowhere in this copy.

Never in the source repository, so not here either:

- browser profiles, cookies or sessions;
- production databases or backups;
- environment files with values (only `.env.example`, which holds names);
- key files.

## Sanitization

Every file was scanned, including source, tests, fixtures, documentation, scripts, configuration, the vendored
extension bundles, CI workflows, agent instructions, hooks and skills.

| Category | What was done |
|---|---|
| People | The real names of founders, salespeople, staff and buyers are replaced by roles, for example "Founder A", "Founder B", "Salesperson C", "Trainer D", "the GM" and "Synthetic Buyer N". GitHub handles are replaced (`@founder-a-gh`, `@founder-b-gh` in `CODEOWNERS`) |
| The pilot dealership | Its name, city and website are replaced: "Pilot Toyota of Fairview", "Pilot Dealer", `www.pilot-toyota.example`. Stock numbers are removed from records |
| Hosts and network | Host names, tailnet addresses and names, IP addresses, the public dashboard and Netlify site names, and SSH users are replaced by placeholders: `cloudhost`, `<box1-vm-tailnet-ip>`, `example-netlify-site`, `*.example` domains |
| E-mail and phone | Replaced by `*.example` and `*.test` addresses and fictional numbers |
| Keys and tokens | None was present in the source as a value, apart from the Supabase anon key compiled into the two vendored extension bundles. That key was replaced (below). Test files keep their obviously fake test keys |
| Third-party ids | GHL location, calendar, contact and appointment ids, and the Supabase project ref, are replaced by `Example…` placeholders |
| Unrelated business | Mentions of the owner's other, unrelated projects that share the cloud host are removed or renamed (`otherproject`) |
| File names | Files whose names carried a person's or the dealership's name are renamed. Examples: `docs/dev/DEVELOPER_START_HERE.md`, `docs/ops/FOUNDER_B_LIVE_ACCEPTANCE.md`, `docs/ops/PILOT_DEALER_PILOT.md`, `ops/cloudhost/`, `ops/net/cloudhost-serve.sh`, `ops/release/preflight-cloudhost.sh`, and 11 decision files in `docs/decisions/` |

Placeholders keep the surrounding code and interfaces intact. Where a value appears in code (a host allow-list, for
example), it is replaced consistently, so tests still match.

Points worth knowing:

- **Vendored extension bundles.**
  - The anon key in `test/fixtures/extensions/market-lister-*/assets/*.js` is replaced by a placeholder JWT ending
    `REDACTED_ANON_KEY_PLACEHOLDER`.
  - That changes the bundles' bytes, so every pin that hashes them was recomputed with the project's own hashing code.
    The pins are in `ops/release/release-blocks.ts`, `test/fixtures/extensions/*-constants.ts`,
    `test/ops.release.test.ts`, `test/ops.prepare-box.test.ts` and `docs/ops/HEADED_WORKER.md`. Before recomputing, the
    method was checked by reproducing the original values from the unmodified bundles.
  - The golden hash `DEPLOYED_BRIDGE_DROPIN_SHA256` in `test/ops.release-store-ui.test.ts` was recomputed the same way.
    The deployed value began `642d2600`.
  - `docs/ops/DEPLOYMENT.md` keeps the original store pin prefix `e63046f5…`, because it records what was deployed.
- **The extension's id.** `hjioofifbjbeieneiaebbfglmjfahlio`, and the store build's public key in
  `ops/release/release-blocks.ts`, are public values: a Chrome extension id is derived from its public key. They are
  kept, because the worker checks them.
- **Inventory fixtures.** `test/fixtures/inventory/dealer-com*` is a trimmed copy of a public Dealer.com listing page.
  The dealership's name and image path are replaced, and the VINs are placeholders. The other dealer-site fixtures are
  synthetic.
- **What the documents record.**
  - Operations records and decision files (`docs/ops/`, `docs/decisions/`) are kept, with names and hosts replaced,
    because they are the record of what ran live.
  - `docs/dev/LESSONS.md` (the developers' own notes on past failures) is kept, because it is part of the development
    workflow.
- **Tests that held replaced values.** Where a test matched a value that was replaced, the test now matches the
  placeholder. Two needed a hand fix: `test/pilot.docs.test.ts` (a box address written as a regular expression) and
  `test/devflow.ownership.test.ts` (the upper- and mixed-case spellings of a GitHub login, which the case-insensitive
  checks compare).
- **One script is left unchanged.** `ops/github/apply-protection.sh` still defaults to the source repository's name.
  It only changes GitHub branch protection, and it needs administrator rights on that repository, which a reviewer
  does not have. The project's own guard hook (`.claude/hooks/guard.mjs`) refuses agent edits to it, and
  `.claude/settings.json` denies running it.

## Changes made for this copy

Beyond the sanitization above, these are the only changes to the source.

| File | Change |
|---|---|
| `README.md` | The candidate-facing README (new) |
| `docs/PROJECT_README.md` | The project's own README, moved here unchanged except for the line about `00_COMMAND_CENTER/` |
| `ENGINEERING_REVIEW.md` | The assignment (new) |
| `DISCOVERY_NOTES.md` | This file (new) |
| `evidence/` | Records exported from a run of the local environment (new) |
| `scripts/discovery/discovery.ts` | `npm run discovery`: starts the existing staging stack and drives the real flows (new) |
| `scripts/discovery/site.ts` | Generates the synthetic dealership website, 240 vehicles (new) |
| `scripts/discovery/seed.ts` | Writes about 30 days of synthetic history into the disposable database (new) |
| `scripts/staging/lib.ts` | Adds the discovery website and photo host names (reserved `*.test` names) |
| `scripts/staging/supervisor.ts` | Adds a `discovery` profile, which serves the synthetic website and loads the seed module. On Linux, without a provisioned lock root, it starts this one worker as a test run (`NODE_ENV=test`), because the worker refuses its development profile guard outside test runs. Adds a `POST /faults/drop-inbox` control route: the existing fault proxy cuts off inbox page loads, for the inbox failure step |
| `scripts/staging/cloud.ts` | In the discovery profile: a `POST /seed` control route (127.0.0.1, random token), a 5-minute inbox schedule and a 1-second gap between website requests (the default is 2 seconds) |
| `scripts/staging/recover.ts` | The wait for the re-sync after the cloud restart can be raised with `STAGING_SYNC_WAIT_MS` (default unchanged: 2 minutes) |
| `test/fixtures/facebook-fake/thread.html` | Its provenance comment no longer names the original city |
| `test/helpers/dealer-site.ts` | The test website server also fills a `{{port}}` placeholder, so photo links can point at a second `*.test` host |
| `package.json` | Adds the `discovery` script |

## Companion repositories

| Repository | Relation | In this copy |
|---|---|---|
| The Chrome extension's repository | Build dependency. Two builds are pinned | Its two pinned builds are vendored, byte for byte apart from the redacted key, in `test/fixtures/extensions/`. Its source repository is not included, and no access to it is granted |
| The Dreidas web app and its Supabase project | Runtime, indirect: the shipped extension checks an access key there | Not included, and no code for it exists in this repository. The key is redacted, so the vendored builds cannot call it |
| Other Dreidas repositories | None | Not included |

Testmarket and the fake Facebook fixtures (`src/testmarket/`, `test/fixtures/facebook-fake/`) are part of this
codebase, so the worker can be exercised without either companion.

## Isolation from production

The local environment (`npm run discovery`) cannot reach production. This is enforced in code and configuration, not
only in the dashboard:

- **No production configuration exists here.** The repository holds no production credentials, keys, hosts or
  addresses (see [Sanitization](#sanitization)).
- **The environment is cleared before start.** `scripts/discovery/discovery.ts` drops every `META_LISTER_*`,
  `DREIDAS_*`, `GHL_*`, `OPENAI*`, `ANTHROPIC*`, `PG*`, `DATABASE_URL` and `TEST_DATABASE_URL` variable before it
  starts anything. It prints the names it dropped, never their values.
- **The cloud is built without integrations.**
  - The staging cloud uses the code's default configuration, with a freshly generated lease key. No GoHighLevel, AI
    model, alert webhook or Facebook sign-in setting is passed to it.
  - Its database is a new embedded PGlite folder in your temp directory.
- **Everything is on loopback.** The cloud, its control port, testmarket, the fault proxy and the synthetic website
  listen on `127.0.0.1`. The control ports need a random token made for the run.
- **The website reader resolves only test names.** The cloud's fetcher uses a resolver that maps only reserved `*.test`
  names to `127.0.0.1` and refuses every other name. It is refused at start if given a real name.
- **The salesperson accounts are testmarket accounts.** Their `platform` is `testmarket` and their base address is the
  local testmarket. The worker's Facebook sign-in path is off unless an environment switch is set at both ends, and
  that switch is dropped before start.
- **The dashboard login is per run.** It is a random password generated for that run. No account or shared secret is
  in the repository.
- **CI cannot deploy.** The workflows (`.github/workflows/`) run on pull requests and manual dispatch only, use no
  repository secrets, and contain no deploy step. This repository has no Actions secrets. Running the workflows here
  would only run the tests.
- **Deploy scripts need what a reviewer does not have.** The scripts in `ops/` that deploy or operate hosts need SSH
  keys, tailnet membership and placeholder host names filled in with real ones. None of those are here.
- **Agent tooling is local.**
  - There is no MCP configuration (`.mcp.json`).
  - The `.claude/` hooks are local guards: they refuse pushes to `main`, merges, deploys and data deletes.
  - The `scripts/dev/` task tooling acts on the clone's own GitHub remote.

## Not available here

| What | Why | What exists instead |
|---|---|---|
| Real Facebook | No accounts, sessions or credentials may be included | Testmarket, an owned Marketplace stand-in, and the fake Facebook pages in `test/fixtures/facebook-fake/`, which the worker's Facebook adapter tests run against |
| AI-drafted replies | They need a model API key | Accounts in review mode store drafts as failed with reason `ASSISTANT_OFF`, with no model call. The assistant is tested with fake model servers (`test/cloud.ai-*.test.ts`, `test/cloud.reply-*.test.ts`). The seed shows sent, pending and skipped drafts as synthetic history |
| GoHighLevel (contacts, appointment booking) | It needs a GHL account and token | Tested against a fake GHL server (`test/cloud.ghl-*.test.ts`). The discovery seed adds a paused synthetic GHL link, with no account and no credential, and appointment history on synthetic leads. The Appointments page shows them |
| The box itself (KVM host, VM, systemd units, Tailscale) | Hardware and private network | The scripts in `ops/`, and the VM rehearsal workflow in `.github/workflows/vm-rehearsal.yml` |
| The live pilot's logs and database | Production data | The dated operations records in `docs/ops/`, with names and hosts replaced |
| `ai-training/` running | A separate package. Its dependencies are not installed by `npm ci` at the root, and it needs model keys | Its source, tests and documents (`docs/ai-training/`) |

## Verification

Checked on 2026-12-16 and 17, before this repository was published, on Linux x86-64 (a container: 4 CPUs, 16 GB, running as
root, no display) with Node.js 22.23.5. "Passed" below means the command was run and its output read.

| Check | Result |
|---|---|
| Fresh clone and install | `git clone` of this repository, then `npm ci` (74 packages) and `npx playwright install chromium`. Passed |
| `npm run typecheck` | Passed, no errors |
| `npm run discovery` | Every step passed, in about 12 minutes. The transcript is [evidence/run-transcript.txt](evidence/run-transcript.txt) |
| Dashboard | Signed in with the run's password. Every page linked from the navigation, plus the setup, inventory source and appointments pages, was opened in Chromium: 24 pages, all HTTP 200, no console errors |
| Live view | The Browsers page and the full view of one salesperson's browser show its live testmarket page |
| Take control | Granted and recorded. On testmarket the picture goes blank and input waits, as the worker passes input only to facebook.com pages |
| Staff reply | A reply written on the Replies page and sent was posted on testmarket by the worker (job `VERIFIED`) |
| Ctrl-C | Stopped every process the run started |
| `npm run test:unit` | Run in the fresh clone with the container's defaults (as root, with its `HTTPS_PROXY` set): 288 files, 259 passed, 17 failed, 12 skipped; 7632 tests, 7314 passed, 54 failed, 264 skipped (43 minutes). The failures, by cause, are listed below the table |
| `npm run test:e2e` | Run in this repository with `HTTPS_PROXY` unset: 27 files, 19 passed, 7 skipped, 1 failed; 218 tests, 142 passed, 76 skipped, none failed (16 minutes). The 7 skipped files are the headed-browser tests, which run only when asked (`META_LISTER_HEADED_TESTS=1`, or `CI=true` on Linux). The failed file, `test/e2e.pilot-rehearsal.test.ts`, passed its 10 tests, but its last check found `README.md` changed during the run: it was being edited. Run again alone, with nothing edited, it passed (10 tests). With `META_LISTER_HEADED_TESTS=1` the headed files stop at their first step: they need a normal user with passwordless `sudo`, and this container runs as root |
| Secret scan | Private keys, cloud and GitHub tokens, Slack, OpenAI, Anthropic, Google and Tailscale key patterns, JWTs: the only matches are the tests' fake keys and the placeholder JWT in the vendored bundles |
| Personal and infrastructure data | A list of the real names, places, hosts, addresses and ids found in the source was checked against every file: no match. E-mail addresses, host names and IP addresses in the repository are placeholders, reserved test names or loopback |
| History | One commit, made fresh. No commit from the source repository |

The 54 failed tests and 5 failed setup steps (17 files), by cause:

| Tests | Files | Cause | Status |
|---|---|---|---|
| 3 | `test/pilot.docs.test.ts`, `test/devflow.ownership.test.ts` | Sanitization: the tests still matched replaced values | Fixed in this copy (see [Sanitization](#sanitization)); both files pass |
| 2 | `test/devflow.check-repo.test.ts`, `test/ops.pilot-operations-doc.test.ts` | Documents name the folders that were left out of this copy (`docs/history/`, `00_COMMAND_CENTER/`, ...) | Expected in this copy. Both pass on the source |
| 41 | `test/worker.facebook-sign-in.test.ts` (36), `test/harness.network-isolation.test.ts` (3), `test/fb-inbox.read.test.ts` (1), `test/worker-fb.pilot-accounts.test.ts` (1). Also a setup step in 4 more files, whose 64 tests were then skipped: `test/worker-fb.retire-target.test.ts`, `test/worker.operator-assist.test.ts`, `test/worker.phase1-saves-groups.test.ts`, `test/worker.store-ui-location.test.ts` | The container sets `HTTPS_PROXY`. The test browsers used it and could not reach the local fakes | Environment. Run again with it unset, all 8 files pass |
| 7 | `test/ops.net-exposure.test.ts`, `test/ops.net-public-dashboard.test.ts`, `test/worker.profile-anchor.test.ts`, `test/infrastructure/runtime/profile_lock.test.ts` | The container runs as root and has no Docker daemon; these tests expect a normal user | Environment |
| 1 | `test/devflow.supervisor.test.ts` (a transient-then-refused GitHub comment) | Not determined | Fails the same way on the unmodified source in the same container |

The failing files were also run on an unmodified copy of the source commit, in the same container. The 13 files in the
last three rows failed there in the same way: the same 49 tests and 5 setup steps. The 4 files in the first two rows
pass on the source.

Not verified here:

- macOS and Windows. The discovery environment was run on Linux only.
- `npm run test:pg`, which needs a PostgreSQL server.
- The headed-browser end-to-end tests (see the table above).
- The GitHub workflows, including the VM rehearsal. They were not run in this repository.
- The `ai-training/` package, which needs its own install and model keys.
- Anything that needs real Facebook, GoHighLevel, a model API key or the dealership box. See
  [Not available here](#not-available-here).
