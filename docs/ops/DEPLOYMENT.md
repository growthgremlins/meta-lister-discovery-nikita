# Deployment: what runs where

What is installed on each production host, at which exact commit, how a release goes out, how it is rolled back, and
where the backups are. The runbooks have the details; this page links to them. Update this page in the pull request
that records a deploy (lesson 21 in `docs/dev/LESSONS.md`).

**Labels.** *verified 2026-12-05 03:2xZ (method)*: read on the host, read-only, by the consolidation's ops check (draft
PR #294). *recorded (source)*: written in the build log or the run log at the time, not re-read on the host.

**Box names.** Box 1 is the first G10, delivered 2026-11-06, now at the Pilot Toyota of Fairview dealership (device
`g10-lot-box-1`, display name "Pilot Dealer", Tailscale `<box1-host>` and `<box1-vm>`). Box 2 is the second G10,
set up on 2026-11-29 at the owner's home (`meta-lister-g10-02`, admin name `<box2-vm>`, dealership "Dreidas
home test box"). Some notes call the Pilot Dealer box "Founder B's box" and box 2 "the home box"; the box-2 live-run log
(`00_COMMAND_CENTER/evidence/2026-11-29-box2-live-run/results.md`) covers work on both.

## Live versions

| Component | Where | Version | Evidence |
|---|---|---|---|
| Cloud, container `meta-lister-cloud` | cloudhost (Docker, `~/meta-lister-pilot`) | **2997374** (main, the merge of PR #478) | upgraded 2026-12-12 23:57Z (`upgrade-history.log`: `pre-upgrade-20261212-235611-1b8e64a-to-2997374`, the rollback point); read 2026-12-13 17:26Z: running image `meta-lister-pilot:2997374`. Configuration: `META_LISTER_PUBLIC_IDLE_MINUTES=240` added to `cloud.env` 2026-12-13 17:26Z (D99, #497) with `apply-cloud-settings.sh` (exit 0, its first run on cloudhost; the `cloud features` line shows `"public_idle_minutes":240`, testmarket untouched, backups resumed, no errors in the next 2 minutes, a box's inbox ingested). Undo: put `cloud.env.before-settings-20261213-172616` back as `cloud.env` and run the script again. Reply modes as read 2026-12-12 09:10Z (not re-read): Founder B REVIEW, Salesperson C REVIEW, Salesperson E AUTO, home REVIEW, the two disabled accounts OFF |
| Testmarket, container `meta-lister-testmarket` | cloudhost | **6f6b6ea** | verified 2026-12-05 03:2xZ (image built 2026-11-07; its source matches the git archive) |
| Worker, box 1 (Pilot Dealer) | VM on the dealership G10, tailnet <box1-vm-tailnet-ip> | **0.1.0-d0d9558** (main via PR #507: 7cf8bff plus the #506 hotfix only), inbox through the Messenger pop-up (`META_LISTER_INBOX_VIA=popup`, D70) | verified 2026-12-13 22:04Z (`/opt/meta-lister-platform/current` points to 0.1.0-d0d9558, `previous` = 7cf8bff; worker active since 22:03:25Z; install `preflight: ready`; the next inbox reads VERIFIED for Salesperson C 22:04Z and Salesperson F 22:05Z) |
| Worker, box 2 (home) | VM on the home G10, tailnet <box2-vm-tailnet-ip>, LAN cloud address | **0.1.0-e0f0cfe** (main, PR #447: the photo host grant) | verified 2026-12-12 ~01:50Z (worker active since 01:15:06Z; `previous` = 7cf8bff, then a1e29d4); re-read 09:2xZ: same. From 2026-12-12 the home box is Codex's isolated lab for #450 (owner); no experimental build or job connects to Pilot Dealer |
| Netlify front | Netlify project `example-netlify-site` (https://example-netlify-site.netlify.app/admin) | files from `ops/netlify-front` | verified 2026-12-05 03:2xZ for `index.html` only: it equals `ops/netlify-front/site/index.html` at 7617fa4. The deploy id and the live redirect rules are unverified. |
| Extension in the worker | both boxes | Store UI build **1.3.0** from `DREIDAS/dreidas-market-lister` **0d14a5c** | verified 2026-12-05 03:2xZ (both workers) |

How the versions got there, newest first (recorded, `00_COMMAND_CENTER/BUILD_LOG.md` and the box-2 live-run log):
- 2026-12-13 22:03Z box 1 worker 7cf8bff to d0d9558. Approved by the owner in chat (deploy d0d9558 to the Pilot Dealer worker once the independent review and full release checks pass; D86). Built and installed by Claude.
  - What it fixes: #506 / PR #507. Salesperson C's inbox reads had failed with `FACEBOOK_INBOX_DIALOG_OPEN` since 06:15Z.
    - Cause: a held (0x0) Notifications panel held a "login from a new device" notification linking to
      `/login_alerts/start/`, and that sign-in link made the panel count as an open dialog.
    - Fix: a sign-in or checkpoint link now refuses only the Messenger panel.
    - d0d9558 is the installed 7cf8bff plus that one commit. No other change from main and no Reliability V2 code.
  - Checks:
    - independent review APPROVE;
    - `npm run test:ci` on d0d9558 exit 0: unit `5529 passed`, e2e `142 passed`, build;
    - `npm run release -- --with-test-fixtures --headed --extension test/fixtures/extensions/market-lister-store-1.3.0
      --extension-build store-ui` (Store pin e63046f5…); `verify-release` passed. Worker tarball sha256 12200bca….
  - Before the install, 22:01:50Z: no job CLAIMED or SENDING; the last reads (Founder B, Salesperson E) had finished at 22:01:42Z.
    `install-worker.sh` exit 0, `preflight: ready`, `worker restarted on meta-lister-platform-0.1.0-d0d9558`.
  - After: all four accounts READY with their reply modes unchanged.
    - Salesperson C's read 22:04:09Z VERIFIED, his first since 06:15Z: 2 new messages, 1 new lead linked to its listing, and a
      review draft written.
    - Salesperson F 22:05Z VERIFIED. Scheduled reads: Founder B and Salesperson E 22:11:58Z VERIFIED, Salesperson C 22:13:58Z VERIFIED, so
      normal monitoring resumed.
  - Salesperson C's posting was paused at 20:33Z for the incident (`unattended-off`, owner-approved) and is back on since
    22:14:46Z (`unattended-on`), with unchanged limits: 3 a day, 60 min apart, the same windows. He stays in REVIEW,
    and nothing was queued at switch-on.
  - Rollback: `sudo bash rollback-worker.sh` (to 7cf8bff). Cloud and box 2 unchanged.
- 2026-12-12 09:08Z cloud e5b6c57 to 1b8e64a (approved by the owner, run by the owner from `src-1b8e64a`, D91; PR #463,
  #458: every reply on a Facebook account outside AUTO needs a person's approval of its exact text). No migration; backup
  `pre-upgrade-20261212-090802-e5b6c57-to-1b8e64a` (1563 files, SHA256SUMS checked). Before: no SEND_REPLY open, no
  inventory run. After: healthz 200, boxes seen within 10 s, SYNC_INBOX VERIFIED 09:10:10Z, 48 listings and 1708 vehicles
  unchanged. 09:10:39Z Founder B and Salesperson C AUTO to REVIEW through `POST /v1/admin/accounts/<id>/reply-mode`
  (`cancelled_reply_jobs: []`). Built from the PR branch, not from main.
- 2026-12-12 01:15Z box 2 worker 7cf8bff to e0f0cfe (main; #446/PR #447: the carscommerce photo host is allowed). Box 1 and the cloud unchanged.
- 2026-12-11 22:14Z cloud 581ce04 to e5b6c57 (`upgrade-history.log` result=ok 22:15:04Z; PR #445, #444: the planner posts a car whose own page was read). Built from the PR branch, not from main.
- 2026-12-11 19:49Z cloud 0d90ffd to 581ce04 (result=ok 19:50:43Z; PR #443, #442: a website sitemap that is a web page). Built from the PR branch, not from main. To make main the source again a founder merges #445 (it carries #443); `git merge-tree` on 2026-12-12 shows it merges into main e0f0cfe without conflicts.
- 2026-12-11 04:26Z cloud 4679674 to 0d90ffd (run by the owner, D91; #416: the website read gives the cloud a turn
  between records, PR #429; #424: onboarding words, PR #428). The first read on it (04:33-04:41Z, 32 pages, 0 errors)
  ran with no failed box contact; the box saw only the restart (04:24-04:26Z). A paste at 02:21Z was refused (a job was
  CLAIMED) and changed nothing. Box unchanged.
- 2026-12-10 21:37Z cloud 30364ed to 4679674 (run by the owner, D91; PR #407: the booking hold; PR #389: the reply
  wording; PR #426, D95: a buyer who is not sure yet gets no times). No migration; backup
  `pre-upgrade-20261210-213626-30364ed-to-4679674`. Configuration version 2 is not active (GLOBAL v1 is live). On it, a
  website read at 22:11Z stopped the cloud answering for 3 minutes (run PARTIAL, `BOX_UNAVAILABLE`; #416). Box unchanged.
- 2026-12-10 18:50Z box 1 worker 987d80e to 7cf8bff (built by the owner, installed by Claude on the owner's yes, D91; #413:
  the Location step types the town alone when the full city brings no suggestion). Cloud unchanged.
- 2026-12-10 18:25Z cloud 24bf2b9 to 30364ed (run by the owner, D91; #411: a website page without its car list is
  read again; #417: a car whose color name does not say a color waits). After the first planner pass (18:26Z) 67 cars
  were held as `COLOR_NOT_KNOWN`. Box unchanged. A cloud update from `main` needs PRs #410, #412 and #418 in it.
- 2026-12-10 08:38Z cloud 1ae8c95 to 24bf2b9 (run by the owner, D91; #409: a car whose only picture is the dealership's ad
  waits). At 08:46Z two cars ([stock no.], [stock no.]) were held as `ONLY_SHARED_PHOTOS`. Box unchanged. A cloud update from `main`
  needs PR #410 in it, or those cars are posted with the ad.
- 2026-12-10 03:28Z cloud 987d80e to 1ae8c95 (run by the owner, D91; #374, D94: every unknown gets a yes or a no). The
  first sweep at 03:29Z settled all five open unknowns: four posts LIVE, one of 2026-11-20 not posted. Box unchanged.
- 2026-12-10 01:03Z cloud 7ccea77 to 987d80e (run by the owner, D91), 01:06Z box 1 worker 2b30a31 to 987d80e (#374, D92:
  used cars only, cheapest first; the approved price typed into the Store's price box; shared ad pictures left out).
- 2026-12-09 about 23:24Z box 1 worker 594d18a to 2b30a31 (#374). Cloud unchanged.
- 2026-12-09 21:22Z box 1 worker 840c12c to 594d18a (#374: the inbox tab goes back only after a take control; 840c12c
  also reloaded drifted tabs every 30 min, against the 2026-12-05 load-once rule). Cloud unchanged.
- 2026-12-09 20:33Z box 1 worker 7ccea77 to 840c12c (#374: the inbox tab goes back to the inbox by itself, as the owner asked). Cloud unchanged.
- 2026-12-09 19:27Z cloud c170186 to 7ccea77, 19:33Z box 1 worker 60ff972 to 7ccea77 (#374, PR #375; the owner asked for Founder B's account to post too and for its
  inconsistency to be fixed). Earlier that day cloud 588f969 to c170186 (18:53Z). The rows for
  testmarket, box 2, Netlify and the extension were not re-checked.
- 2026-12-05 about 02:10Z: box 1 worker fb3c0ee (pop-up reader; the owner approved the install and one read); 02:31Z the
  dealership was turned on with the pop-up (BUILD_LOG, last entry, d9af15c). Before it, six probe releases ending at
  fdd17d3 on box 1 only.
- 2026-12-04 23:34Z: cloud and both boxes a1e29d4 (D69, inbox hints off), backup
  `pre-upgrade-20261204-233415-2a5eb15-to-a1e29d4`.
- 2026-12-04 22:26Z: cloud and both boxes 2a5eb15 (D68), from cloud 56a9144, box 1 c2c4818, box 2 1122d98.
- 2026-12-04 06:57Z: cloud 151d092 to 56a9144 (box-2 live-run log). The 2026-12-04 audit's "cloud 56a9144, box 1
  0af9fcd" is out of date.

Not in the table: the export VM `<export-vm>` on cloudhost (Incus) is paired as device `cloudhost-export-vm` but
cannot reach Facebook; its account was disabled on 2026-11-30 (recorded, BUILD_LOG 2026-11-30 doc-27-cloud-ca4cb70).

## Where the code comes from

No host pulls from GitHub. Builds and releases run on the owner's dev PC (audit 2026-12-04, section B):
- **Cloud:** `git archive <commit>` copied to cloudhost as `~/meta-lister-pilot/src-<sha7>`; `upgrade-cloud.sh` builds
  the image on the host (it pulls the node base image from Docker Hub and packages from npm).
- **Worker:** `npm run release` makes a tarball with `RELEASE.json` and a `.sha256` file; it is copied to the VM and
  installed with `install-worker.sh` (which downloads Node.js and Playwright's browser).
- **Extension:** byte-exact vendored builds under `test/fixtures/extensions/`, pinned by commit and tree hash in
  `ops/release/release-blocks.ts`: Store 1.3.0 at 0d14a5c (on the extension repo's `master`) and the bridge 1.4.3 at
  0c37f10, which is reachable in `DREIDAS/dreidas-market-lister` only from its branch `cycle3/pilot-build` (audit,
  section B).
- **Netlify front:** `ops/netlify-front/` (forwards `/admin` to the cloud's public listener, see its README); not linked
  to a repository.

## Release procedure

Every step on a production host needs the owner's explicit OK, and an install that applies a migration says so when
asking (lesson 4). Steps, with the runbooks that hold the details:
1. **Build** (Claude or a founder, D91): `npm run release` on the exact commit, in a clean release worktree
   (`git worktree add --detach .worktrees/release-<sha7> <sha>` of a commit on `origin/main`, then `npm ci`; the session
   guard refuses a release anywhere else, from a tree with changed tracked files or from a commit not on main), with the
   flags recorded in the 2026-12-04 build-log entries (`--with-test-fixtures --headed --extension
   test/fixtures/extensions/market-lister-store-1.3.0 --extension-sha256 <sha> --extension-build store-ui`;
   `<sha>` is `STORE_UI_PIN`'s `source_tree_sha256` in `ops/release/release-blocks.ts`, not its `tree_sha256`).
2. **Check:** `npm run test:ci` on that sha (lesson 13), then `node --import tsx ops/release/cli.ts verify-release
   <path>/RELEASE.json` (from PowerShell with a full path). `docs/ops/PILOT_RELEASE.md` has the preflights.
3. **Cloud** (a founder; the session guard refuses `upgrade-cloud.sh`): check that no inventory run is RUNNING
   (lesson 5), then on cloudhost, from
   `~/meta-lister-pilot/src-<sha7>/ops/pilot-linux`: `bash upgrade-cloud.sh <commit>`. It refuses unless the cloud is
   idle and the disk has room, pauses the backup cron, writes `backups/pre-upgrade-<time>-<old>-to-<new>/`, builds the
   new image beside the old one, starts it held (no published port, `--network none`; #531), checks `/healthz` inside
   it and leaves testmarket alone; a failure while held rolls back by itself. Then it records `upgrade <record> reopened`
   and starts the new image with its ports; a failure from there is NOT rolled back (owner rule 2026-12-14): the new
   cloud is left as it is, fix it forward. Details: `docs/ops/PILOT_CLOUD.md`, "Upgrading the cloud on cloudhost".
4. **Worker** (Claude after a founder's yes for this install, or a founder; D91): copy the tarball and its `.sha256` to
   the VM, then `sudo bash install-worker.sh <tarball>`
   (`ops/vm/install-worker.sh`; install when no job runs). It keeps the old release as `previous`. Expect
   `preflight: ready`, and check the cloud shows the device online on the new version.
5. **Netlify front** (owner; the guard refuses `netlify deploy`): from `ops/netlify-front`,
   `netlify deploy --prod --dir site --site <id> --no-build`.
6. **Record** the versions, the backup name and the checks in this page's table, in a pull request.

The cloudhost host layout (cron, helper scripts, Tailscale serve and Funnel) is documented in `ops/cloudhost/README.md`.

## Rollback

- **Cloud:** `bash rollback-cloud.sh --to <pre-upgrade record>` (`ops/pilot-linux/rollback-cloud.sh`), only for an
  upgrade that failed while held and whose automatic restore failed, once (#531, owner rule 2026-12-14). After the
  reopen, after a successful upgrade (also records from before #531), after an earlier restore of that record or after a
  later upgrade it refuses (exit 2, nothing changed): the way back is a fix forward, or a restore by hand only after a
  reconciliation of everything since and a separate founder approval. It starts the old
  image on the pre-upgrade backup. Data written after that backup (jobs, messages, sign-ins) is moved to
  `data.failed-<time>/`, never deleted, and has to be reconciled by hand. 39 cloud images are kept on the host, but
  the script only accepts a target that still has a `pre-upgrade-*` backup with a valid `SHA256SUMS`: that left 24
  targets, the newest `--to pre-upgrade-20261204-233415-2a5eb15-to-a1e29d4` (verified 2026-12-05 03:2xZ, images and
  backups listed on the host).
- **Worker:** `sudo bash rollback-worker.sh` on the VM switches to `previous` (`--to <release>` picks another kept
  release). Box 1's `previous` is fdd17d3 and it keeps 46 releases; box 2's `previous` is 2a5eb15 (verified 2026-12-05
  03:2xZ). Profiles, locks and device trust are not touched (`docs/ops/PROFILE_LOCKS.md`).
- **No VM snapshot** was taken before the recent installs: the G10 hosts are not reachable from the dev PC (recorded,
  BUILD_LOG 2026-12-04).
- **Never tested on a real host.** No cloud rollback has ever run; the only restore drill was on 2026-11-09, on the
  Windows setup. Issue #312.

## Backups

- **Where (since 2026-12-12 02:11Z, #451):** `~/meta-lister-pilot/backups` is a symlink to `/srv/data/meta-lister/backups`
  on cloudhost's second disk (`/dev/sdb1`, 1 TB HDD, ext4, UUID `<disk-uuid>`), not the SSD that holds the live data.
  Moved with `move-backups-to-hdd.sh`: 22 folders, 100 GB, each checked on the HDD against a SHA256 manifest, then
  re-read from the platters before the SSD copies were deleted (SSD free 21 GB -> 120 GB, 91% -> 42% used). Still no
  off-host copy (issue #307). SMART health of the HDD is not verified (`smartctl` not installed).
- **Guard:** `~/meta-lister-pilot/backup-drive` names the mount point and UUID; `backup.sh` (and, from the next release
  with #451, `upgrade-cloud.sh` and `compact-cloud-db.sh`) refuse before stopping the cloud if the disk is not mounted,
  is another filesystem, or `backups` is not the link to it.
- **Schedule:** cron runs `backup.sh` at `0 */6`. Since 2026-12-12 02:11Z the host runs the repo's
  `ops/cloudhost/host-scripts/backup.sh` (#451): the cloud stops only for a copy of `data/` to an SSD staging folder (as
  long as before, about a minute), then the copy goes to the HDD with a `SHA256SUMS` manifest checked there before
  `backup ... ok` is logged; `~/meta-lister-pilot/status/backup.json` holds the last result. The previous script is kept
  as `backup.sh.bak-20261212-021141`. `compact.sh` is no longer in cron.
- **Retention (since 2026-12-12, #451):** `prune-backups.sh` with 6-hourly backups for 24 hours (the 4 newest always),
  the midnight one of each of the 7 days before, and `pre-upgrade-*`/`pre-compact-*` (the rollback points) for 10 days.
- **Size:** 32 folders, 67.8 GB after the 2026-12-05 prune (7 periodic, 24 `pre-upgrade-*`, 1 `pre-vacuum-*`). Each
  backup is about 3.6 to 3.9 GB since 2026-12-04, and the database grows about 450 MB a day (read on the host,
  2026-12-05 20:4xZ).
- **Restore:** `restore.sh` (drill or real restore); see `docs/ops/PILOT_CLOUD.md`, "Backups, restore drill and real
  restore on cloudhost".

**Disk-fill risk (issue #314).** On 2026-12-05 03:2xZ the cloudhost disk had 47 GB free and use grew about 14 GB a
day (fill estimated around 2026-12-08). The retention change of 2026-12-05 20:44Z took it from 36 GB free (83% used)
to 66 GB free (69% used): 25 periodic backups, `~/scratch-db` (2.6 GB) and 13 cloud images with no pre-upgrade backup
were removed. On 2026-12-10 21 old backups were deleted (owner's OK): 15 left, 59 GB free (72% used) at 01:46Z. Still open:
the off-host copy (#307) and the database's own growth. `upgrade-cloud.sh` refuses to run
when free disk is under twice `data/` plus 2 GB; a full disk can stop the cloud and the backups.

## Who may deploy

- Only with a founder's explicit OK for that install: Founder A, or Founder B on his own (D86, 2026-12-05). Claude sessions never deploy, restart or write on cloudhost or the
  boxes on their own. A Claude session builds and checks a worker release itself in a clean release worktree, and
  installs it on a box after a founder's yes for that install in the session (D91, 2026-12-07); the founder does not
  type the commands. The session guard (`.claude/hooks/guard.mjs`) still refuses a release built anywhere else, and
  `deploy.sh`, `seed.sh`, `upgrade-cloud.sh` and `netlify deploy`: a founder runs those.
- In practice everything runs from the owner's PC: the one ssh key for every host, the Netlify CLI login and the secret
  files are there (audit 2026-12-04, section F). Founder B has maintenance logins on cloudhost (port 2222), the G10 host
  and the worker VM (BUILD_LOG 2026-11-29 doc-27), but the pilot folder on cloudhost is in the `opsuser` user's home and
  not readable by `founder-b`.
- Founder B may build, deploy and roll back on his own (D86). The host access he still lacks (the cloudhost pilot folder,
  box 2, Netlify) is issue #339.

## Other runbooks
- `docs/ops/PILOT_CLOUD.md`: the cloudhost cloud, its settings, health checks, backups, upgrades.
- `docs/ops/PILOT_RELEASE.md`: release checkpoint, preflights, post-checks.
- `docs/ops/PILOT_OPERATIONS.md` and `docs/ops/OPERATOR_GUIDE.md`: day-to-day operation.
- `docs/ops/PUBLIC_DASHBOARD.md`: the public listener and Funnel; `ops/netlify-front/README.md`: the Netlify address.
- `docs/ops/BOX_PREP.md`, `docs/ops/G10_NETWORK.md`, `docs/ops/G10_OFFSITE.md`: box preparation and networking.
- `docs/ops/PROFILE_LOCKS.md`, `docs/ops/INVENTORY_BOX_COLLECTION.md`: what the worker install sets up.
- `docs/ops/RESCUE.md`: when something is broken.
