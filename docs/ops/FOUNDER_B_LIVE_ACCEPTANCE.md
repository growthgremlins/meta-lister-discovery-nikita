# Founder B live acceptance runbook

> The first live test uses the owner's own account (`docs/ops/OWNER_LIVE_TEST.md`); this runbook is for the salesperson's later enrollment.

**Status: NOT RUN.** No step on this page has run on cloudhost, the G10 host, its VM, Tailscale or Facebook. It is the
procedure an operator follows on the day, once the owner has approved it. Nothing here is PASS. Every result so far
behind it is TESTMARKET, SIMULATED, STUB or REHEARSAL. Listing, inbox and replies on Facebook stay closed (O01, O02):
`OPEN_PLATFORMS` in `src/cloud/services/jobs.ts` is still `{'testmarket'}`.

Owner directive, 2026-11-15 (session meta-lister-platform-98): prepare the G10 so Founder B, the authorized Pilot Dealer
Toyota of Fairview salesperson, can enroll his own Facebook account remotely, activate the real Dreidas Market Lister
extension with his own access key, and later run a controlled on-device Marketplace workflow. Every browser,
extension and Facebook session runs on the G10's Linux VM. cloudhost is the control plane. The owner's Windows PC is
not an operational dependency. While the owner sleeps: no G10 deployment, Tailscale Funnel OFF, no sign-in to Founder B's
account, no listing, no buyer message.

This page holds no key, token, password, email address or phone number. Values appear as `<placeholders>`.

**Status update 2026-11-19 (task doc-8).** Several "BLOCKED" and "pending" reasons below are obsolete. Shas come from
the supervisor's status, read 2026-11-20 01:38Z.

- Cycle 2 (PR #108) was integrated at 92996e1 (mrg-108-headed-runtime) and accepted on the G10 at 13c8f42 in window
  W2g.
- rel-6 was integrated at 531b95c, and `docs/ops/HEADED_WORKER.md` exists.
- sgn-1 (eeeeff9), sgn-2 (d10f0b5), sgn-3 (2e147bb), sgn-4 (c265aec) and ops-6 (4334697) are integrated.
- Cycle 3 (PR #116) was integrated at e520e54.
- Owner decision D35 makes the Store 1.3.0 build, driven through its own UI, the listing path. It was integrated at
  3587ef2 and deployed to the G10 in window W4. There the owner's licence carried over without being entered again,
  and the owner's account is READY (session 98 report, 2026-11-19, LIVE COMPONENT; no publish ran).
- ai-2 was cancelled and finished as ai-2b, integrated at 5021adc. The conversation runtime ai-5 is integrated at
  266d1cb and is SIMULATED only.

The steps and their approvals are unchanged, and every step on this page is still NOT RUN. Step 4 names the bridge
build. Under D35 the bridge build is the rollback path, so step 4 must be checked against D35 before it is used.

Read with it: `docs/ops/PILOT_RELEASE.md` (the release steps this page only adds to), `docs/ops/FACEBOOK_SIGN_IN.md`,
`docs/ops/REMOTE_SIGN_IN.md` (including the `remote-sign-in.sh` section), `docs/ops/PILOT_DEALER_PILOT.md`, and the W1
evidence `00_COMMAND_CENTER/evidence/2026-11-15-pilot-release-dd94631/results.md` on branch
`evidence/pilot-release-dd94631-2026-11-15`. `docs/ops/HEADED_WORKER.md` does not exist yet: **rel-6 is pending**. Until
it lands, the headed facts come from `docs/ops/CYCLE2_OPS_HANDOFF.md` on PR #108 (branch `task/cycle2-impl`, head
`81af8e8`), which is a proposal and not on `staging/program`. (doc-8: rel-6 has landed, at 531b95c, so read
`docs/ops/HEADED_WORKER.md`.)

## The five tracks

They are separate. A result in one never counts for another.

| Track | What it proves | Steps | Today |
|---|---|---|---|
| A. Headed-runtime acceptance | The worker runs a headed Chromium on the VM, and the TEST sellers still work | 1 | BLOCKED: Cycle 2 (PR #108) is not on `staging/program`; rel-6 pending (doc-8: both integrated, 92996e1 and 531b95c; Cycle 2 accepted on the G10 in W2g) |
| B. Remote Facebook sign-in | Founder B signs into his own account from his phone, the identity check passes, and the session survives a restart and a reboot | 2, 3 | NOT RUN (needs track A and the approvals in step 0) |
| C. Real extension activation | Founder B types his own key on the extension's page in his G10 profile and the extension says it is valid | 4 | BLOCKED: Cycle 3; only inside step 2's window, a later window on a READY account needs owner decision 3 (doc-8: Cycle 3 is integrated at e520e54; under D35 the Store build is the listing path, at 3587ef2) |
| D. Listing creation | One car listed on Marketplace through the platform | 5a | BLOCKED: O01 and Cycle 3 (doc-8: Cycle 3 is integrated at e520e54; O01 is still open and each publish needs the pil-3 approval) |
| E. Inbox integration (with GHL and reply AI) | Buyer messages read, recorded, handed to GHL, answered | 5b–5d | BLOCKED: O02, D31, ai-2 (doc-8: ai-2 was finished as ai-2b, 5021adc, and the runtime ai-5 is integrated at 266d1cb, SIMULATED; O02 and D31 stand) |

Step 6 (dev PC off) and step 7 (evidence and the morning report) cover all tracks.

## Where things run

```bash
ssh opsuser@cloudhost                                                         # cloudhost: the pilot cloud (Docker)
ssh -J opsuser@cloudhost metalister@192.168.50.192                            # the G10 host
ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10  # the VM (two hops)
```

`$P` is `~/meta-lister-pilot` on cloudhost. The pilot box is `dev_0mw6bg93a33385620bb2d1b82` ("g10-lot-box-1"). The TEST
sellers are `acc_0mw6bgls55a342bd784b2ba84` and `acc_0mw6bgls99423e33b72da2eb6`. At W1 the cloud ran `dd94631` and the
worker `0.1.0-26f7a4d` (W1 evidence). Neither has the Facebook sign-in or the remote link: `dd94631` has no
`META_LISTER_FACEBOOK_SIGN_IN` and no `META_LISTER_REMOTE_SIGN_IN_ORIGIN`.

### The session-check call (no admin-tool command yet)

The admin tool has no `session-check` command and its `add-account` makes testmarket accounts only. The dashboard has
no session-check button either. Both steps below therefore use the JSON API on cloudhost. The token stays in the
subshell and goes to curl on standard input; it is never printed or saved:

```bash
# On cloudhost. <PATH> and <BODY> are given in each step.
( set -a; . ~/meta-lister-pilot/secrets.env; set +a
  T="$(bash ~/meta-lister-pilot/admin.sh login --email "$PILOT_ADMIN_EMAIL")"
  printf 'authorization: Bearer %s\n' "$T" | curl -sS --cacert ~/meta-lister-pilot/data/tls/ca.crt -H @- \
    -H 'content-type: application/json' -d '<BODY>' "https://$(cat ~/meta-lister-pilot/lan-ip):8443<PATH>"; echo )
```

Call it `api POST <PATH> <BODY>` below. A session check is
`api POST /v1/admin/accounts/<FOUNDER_B_ACC_ID>/session-check {"wait_seconds":90}`. Its answer is
`{ enrollment_id, state, reason, session_state, account_status, account_status_reason }` (`FACEBOOK_SIGN_IN.md`). Paste
it into the evidence as it is: it holds no secret.

---

## Step 0. Preconditions (all must hold before anything changes a machine). NOT RUN

| # | Check | Pass | Stop if |
|---|---|---|---|
| 0.1 | Owner approval for the release, written in the issue: `APPROVED for release <SHA7> (W3 combined, cloud + worker + headed + Facebook sign-in) by ____ on ____-__-__` | Line filled in | Blank |
| 0.2 | Owner approval for Founder B's window: `APPROVED Founder B window <date> <start>–<end> UTC, Funnel on for at most 60 min, scope: sign-in only / sign-in and extension activation, by ____`. "Sign-in and extension activation" is possible only if every step 4 condition holds that day (see step 4 for why it must be the same window) | Line filled in, window not yet past, scope chosen | Blank, the window is past, or activation chosen while step 4 is BLOCKED |
| 0.3 | O06: the owner approved the notice wording (`PILOT_DEALER_PILOT.md` section 5), and Founder B's **written** consent is in hand | Both recorded in the issue (no copy of personal data in git) | Either missing |
| 0.4 | D24: Pilot Dealer's authorization note (who, role, date) recorded by an admin | Recorded | Missing |
| 0.5 | The pilot box belongs to Pilot Dealer's dealership: `bash $P/admin.sh dealerships` gives Pilot Dealer's `dealership_id` (not yet recorded in any file, `PILOT_DEALER_PILOT.md`), then `bash $P/admin.sh diagnose --dealership <dealership_id>` lists `dev_0mw6bg93a33385620bb2d1b82` among its computers (`admin.sh devices` shows no dealership) | Matches | The box is under another dealership: stop and ask the owner (Founder B's account would land in the wrong tenant) |
| 0.6 | Funnel is allowed for the cloudhost node only, MagicDNS and HTTPS certificates on (the owner's Tailscale admin steps in `REMOTE_SIGN_IN.md`) | The owner confirms the three admin steps in the issue, and `bash remote-sign-in.sh status` prints `REMOTE SIGN-IN FUNNEL: OFF` (`on` itself refuses a node without the `funnel` attribute) | Funnel not allowed, or already ON |
| 0.6b | The one-time steps on cloudhost (`REMOTE_SIGN_IN.md`, "The one-time steps on cloudhost"), done by the `ops` agent under the release approval 0.1 and **before the window day**, as the pilot user: `sudo tailscale set --operator=$USER`, `sudo loginctl enable-linger $USER`. Then the read-only checks the script's `on` makes: `tailscale version`, `tailscale funnel --help`, `loginctl show-user "$(id -un)" -p Linger --value`, `systemctl --user show-environment >/dev/null && echo user-manager-ok`, and `tailscale serve status --json` and `tailscale funnel status --json`, both **without sudo** | Version (first line) at least 1.38.3; the help lists `--bg`, `--https` and `--set-path`; `yes`; `user-manager-ok`; both status calls print `{}` or `null` (this user can read them, and nothing is served) | Any other answer. Each one makes `on` print `REFUSED` (exit 2) in the window, which then ends by the stop rules. Fix it before the window, never inside it |
| 0.7 | Founder B's Facebook profile link, given by Founder B: `https://www.facebook.com/<vanity>` or `profile.php?id=<id>` | In hand | Missing or not a profile address |
| 0.8 | Cycle 2 acceptance evidence on the release sha: CI green, VM rehearsal green, the headed variant `HEADED TESTS: required=true` (PR #108 only) passed (`CYCLE2_OPS_HANDOFF.md` item 5) | `gh run list --commit <SHA> --limit 10` shows `CI` and `VM rehearsal` both `success`; the headed suite has no skip | Any red, skipped or missing |
| 0.9 | No other session works on the G10 (the cycle2 or cycle3 sessions, `ops`) during the window | Confirmed in the issue by the coordinator | Anyone else holds G10 work |
| 0.10 | No Chromium of another user on the VM. The profile guard launches only on CLEAR and fails closed with `RECONCILIATION_UNCERTAIN` (`src/worker/profile_guard.ts`) when it cannot prove no other process uses a profile | On the VM, `ps -eo user:20,pid,args \| grep -E '[c]hrom(e\|ium)'` shows no line, or only lines owned by `meta-lister-worker` | Any other user's browser: stop; do not kill it without knowing whose it is |
| 0.11 | Doc-4's read-only Supabase checks 1–3 (`PILOT_DEALER_PILOT.md` section 2.4) pasted, ids only, no key | `auto_global.enabled = false`; no Pilot Dealer `auto_settings` row or both false; Founder B's key `internal = true`, `auto = false`, `auto_consented_at` null | Any other value: the legacy scheduler could act; stop |

Evidence: the filled approval lines and the outputs of 0.5, 0.6, 0.6b, 0.8, 0.10 and 0.11.

---

## Step 1. Track A: the W3 combined release (only the delta to PILOT_RELEASE.md). NOT RUN

Run `PILOT_RELEASE.md` steps 1 to 7 for `<SHA>` exactly as written, with the changes below. `<SHA>` must contain Cycle 2
(PR #108), sgn-1, sgn-2, sgn-3, sgn-4 and ops-6. **Today it cannot:** PR #108 is open. Until it is merged and rel-6
lands, track A is BLOCKED and so is everything after it. (doc-8: obsolete. PR #108 is integrated at 92996e1, rel-6 at
531b95c, and sgn-1 to sgn-4 and ops-6 are integrated, see the status update at the top. The G10 runs 3587ef2, which
contains them all.)

**Names in track A that exist only on PR #108** (`task/cycle2-impl`, `81af8e8`), not in the integrated code on
`staging/program`. Each is marked "(PR #108 only)" where it is used. They are pending Cycle 2 and rel-6, and rel-6 may
rename them; use `HEADED_WORKER.md` once it lands. The integrated worker today knows only `META_LISTER_HEADLESS`
(`src/worker/main.ts`; `ops/vm/meta-lister-worker.service` sets it to `true`) and starts no display server.

| Name | Kind | Used in |
|---|---|---|
| `META_LISTER_BROWSER_MODE` | worker setting in `10-headed.conf` | 1b |
| `BROWSER_MODE_CONFLICT` | worker exit reason | 1b |
| `scripts/measure-headed-browser.mjs` | the headed self-check | 1c |
| `Xvfb` (`pgrep -u meta-lister-worker Xvfb`) | the display server the headed worker starts | 1d, 1e |
| `headed browser identity` | worker log line at launch | 1e |
| `HEADED TESTS: required=true` | headed CI variant summary | 0.8 |

### 1a. Before PILOT_RELEASE step 3: the cloud settings

On cloudhost, add two lines to `~/meta-lister-pilot/cloud.env` (the cloud reads it only when a script creates the
container, so `upgrade-cloud.sh` brings them in; `docker restart` would not):

```bash
# On cloudhost
META_LISTER_FACEBOOK_SIGN_IN=enabled
META_LISTER_REMOTE_SIGN_IN_ORIGIN=https://cloudhost.<tailnet>.ts.net
```

- The origin is the node's MagicDNS name exactly, `https://`, no path, no trailing slash. `remote-sign-in.sh on` refuses
  any other value.
- Check first that neither name is already in `cloud-run.args`: a setting recorded there is changed there
  (`PILOT_CLOUD.md`, "Changing a cloud setting").
- Before the switch, list READY Facebook accounts (`GET /v1/admin/accounts`). There should be none.
- **Pass after step 3:** the `cloud features` start line shows `"remote_sign_in":"on"`. The Facebook setting has no
  start-line field; it shows in behaviour: a manual READY for a Facebook account is refused `READY_NEEDS_SESSION_CHECK`.
- **Stop:** the cloud refuses a value and `upgrade-cloud.sh` rolls back by itself. Fix `cloud.env` and start again.

### 1b. After PILOT_RELEASE step 5: the worker drop-ins

On the VM, after `install-worker.sh` passed and before step 6:

```bash
# On the VM
sudo tee /etc/systemd/system/meta-lister-worker.service.d/10-headed.conf >/dev/null <<'EOF'
[Service]
Environment=META_LISTER_BROWSER_MODE=headed
Environment=META_LISTER_HEADLESS=false
EOF
sudo tee /etc/systemd/system/meta-lister-worker.service.d/facebook-sign-in.conf >/dev/null <<'EOF'
[Service]
Environment=META_LISTER_FACEBOOK_SIGN_IN=enabled
EOF
sudo systemctl daemon-reload && sudo systemctl restart meta-lister-worker.service
```

- `10-headed.conf` is the Cycle 2 proposal (`CYCLE2_OPS_HANDOFF.md` item 1, PR #108); rel-6 may change it. Use the text
  from `HEADED_WORKER.md` once rel-6 lands. `META_LISTER_BROWSER_MODE` (PR #108 only) is unknown to the integrated
  worker, which would ignore it. Never write an empty `Environment=META_LISTER_HEADLESS=`: with PR #108 the worker then
  exits 2 with `BROWSER_MODE_CONFLICT` (PR #108 only; the integrated worker has no such check).
- `facebook-sign-in.conf` is from `FACEBOOK_SIGN_IN.md`.
- **No `META_LISTER_EXTENSION_ACTIVATION_URL` now.** It is added only in step 4, once Cycle 3 gives the pinned id.
- **Pass:** `systemctl is-active meta-lister-worker` is `active`; the `worker running` journal line; `preflight-vm.sh`
  (2c) every row PASS.
- **Stop:** the worker does not stay active, or any 2c FAIL: go to the rollback below.

### 1c. The headed self-check (VM)

The Cycle 2 proposal (`CYCLE2_OPS_HANDOFF.md` item 3). `scripts/measure-headed-browser.mjs` (PR #108 only) is not in
the integrated code, and neither are the pass fields below; use the exact command from `HEADED_WORKER.md` once rel-6
lands:

```bash
# On the VM (proposal, PR #108)
sudo systemd-run --wait --pipe --uid=meta-lister-worker -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes \
  -p NoNewPrivileges=yes -p UMask=0077 -p ReadWritePaths=/var/lib/meta-lister-worker \
  --setenv=PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright \
  /usr/local/bin/node /opt/meta-lister-platform/current/scripts/measure-headed-browser.mjs --accounts 1 --settle 5 --fixture local
```

- **Pass:** exit 0, `headless:false`, executable `chrome-linux64/chrome`, a display `:N`, no `--headless` and no
  `--remote-debugging-port` in the browser's arguments. It uses a temporary profile and the local fixture only.
- **Stop:** anything else. Remove the headed drop-in (rollback layer 2).

### 1d. The TEST sellers' headed inbox checks, one restart, one reboot

PILOT_RELEASE step 6a, now headed:

```bash
# On cloudhost
bash ~/meta-lister-pilot/admin.sh sync-inbox --account acc_0mw6bgls55a342bd784b2ba84 --wait --timeout-s 300; echo "exit=$?"
bash ~/meta-lister-pilot/admin.sh sync-inbox --account acc_0mw6bgls99423e33b72da2eb6 --wait --timeout-s 300; echo "exit=$?"
```

- **Pass:** both `exit=0`, `VERIFIED` at attempt 1. While each runs, on the VM `pgrep -u meta-lister-worker Xvfb`
  (PR #108 only: the integrated worker starts no Xvfb, so on it this prints nothing) shows one process, and the 2c
  profile lock check passes for that profile.
- Then PILOT_RELEASE step 6d once: `sudo systemctl restart meta-lister-worker` (VM), both checks again; then
  `sudo virsh reboot meta-lister-vm` (G10 host), both checks again. Same pass each time, with no fresh TEST sign-in.
- **Stop:** `NEEDS_ATTENTION`, `LOGGED_OUT`, `OWNERSHIP_LOST`, `PROFILE_BUSY`, `PROFILE_LOCK_UNAVAILABLE` or
  `RECONCILIATION_UNCERTAIN` that stays after one retry.

### 1e. Rollback, one layer at a time (stop at the first layer that brings things back)

1. **Cloud:** `bash ~/meta-lister-pilot/src-<SHA7>/ops/pilot-linux/rollback-cloud.sh` (type `ROLLBACK`). It starts the old
   image with the same `cloud.env`; `dd94631` does not read either new setting. Reconcile every `UNKNOWN` job with
   `admin.sh reconcile --id <job_id>`; never resend.
2. **Headed drop-in:** `sudo rm /etc/systemd/system/meta-lister-worker.service.d/10-headed.conf && sudo systemctl
   daemon-reload && sudo systemctl restart meta-lister-worker`. Pass: no `headed browser identity` line (PR #108 only)
   at the next launch and `pgrep -u meta-lister-worker Xvfb` (PR #108 only) prints nothing.
3. **Worker:** `sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh` → `worker running on <previous>`.
   Remove `facebook-sign-in.conf` too if the previous release has no Facebook sign-in.
4. **Snapshot revert, last:** `RESCUE.md` "Restore the VM from a snapshot" with `pre-release-<SHA7>`, only if 3 fails. It
   loses everything after the snapshot (PILOT_RELEASE step 5).

### 1f. The switch-off (when the pilot sign-in work ends, or on any stop)

1. `bash remote-sign-in.sh off` on cloudhost, then `bash remote-sign-in.sh status` shows `REMOTE SIGN-IN FUNNEL: OFF`.
2. Remove `facebook-sign-in.conf` on the VM, `daemon-reload`, restart the worker. The worker then refuses any Facebook
   sign-in or check (`EXTERNAL_GATE_NOT_PASSED`). This is the fast switch.
3. Remove both lines from `cloud.env`. They take effect when a script next creates the cloud container (the next
   `upgrade-cloud.sh` or `rollback-cloud.sh`); until then the Funnel being off and the worker refusing close the path.

Evidence: everything PILOT_RELEASE step 7 lists, plus the `cloud.env` diff (names only), both drop-in files, the
self-check output and the restart and reboot check results.

---

## Step 2. Track B: Founder B's window. NOT RUN

Only inside the window of 0.2, after track A passed. Never while the owner sleeps.

**Three clocks.** Whichever ends first ends Founder B's chance in this window:

| Clock | Length | Where it is set |
|---|---|---|
| The Funnel | 60 minutes from `on --minutes 60`, then it turns itself off | `ops/pilot-linux/remote-sign-in.sh` |
| The sign-in | 30 minutes from **Start sign-in**, sooner after 10 minutes with no input and no viewer connecting; the box must pick it up within 2 minutes. Past the sign-in's own end time the link opens nothing more | `ENROLLMENT_LIMITS` (`maxSeconds` 1800, `idleSeconds` 600, `requestSeconds` 120) in `src/cloud/services/enrollment.ts` |
| The link | From the moment it is made, `META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES` minutes (default 30, at most 60). Leave the default: the sign-in ends at 30 minutes anyway. The Accounts row shows "Remote sign-in link live until HH:MM UTC" | `src/cloud/services/sign-in-links.ts` |

So never make the link in advance. Press **Start sign-in** only after Founder B has told the owner he is ready now, with
his phone in hand. Make the link right after, and the owner sends it at once.

**What the owner tells Founder B before the window** (in the owner's own words; the notice and consent of 0.3 are separate):

- Open the link on your own phone and sign into your own Facebook account yourself. If Facebook asks for the code of
  the two-factor sign-in **you set up yourself** (your authenticator app, a text message, or approving on your other
  device), enter or approve it yourself. That is expected.
- Press **I'm signed in** only when you see your own Facebook home page.
- If Facebook shows anything else, stop: "confirm it's you", "unusual activity", a request for a photo or an ID, a
  puzzle, a restriction or "account disabled" message, a code step you did not set up or do not recognise, or a page
  that does not look like Facebook. Press **Cancel sign-in** on your page, tell the owner what it said, and do not try
  again.
- Only if 0.2's scope includes activation: the extension words of step 4.

1. **Create the account** (cloudhost). The admin tool cannot make a Facebook account, so use the API:
   `api POST /v1/admin/accounts {"device_id":"dev_0mw6bg93a33385620bb2d1b82","display_name":"Founder B (Pilot Dealer)","platform":"facebook_marketplace","platform_base_url":"https://www.facebook.com","external_handle":"<Founder B's profile link>"}`.
   Pass: 201, `status` `PENDING_ENROLLMENT`, the handle normalized (no full address kept). Stop on
   `FACEBOOK_ADDRESS_NOT_ALLOWED` or `FACEBOOK_HANDLE_INVALID`. Record `<FOUNDER_B_ACC_ID>`.
2. **Funnel on** (cloudhost, from `~/meta-lister-pilot/src-<sha7>/ops/pilot-linux`): `bash remote-sign-in.sh on
   --minutes 60`. Pass: the self-test passed and the history log has `self-test-passed`. Stop: `REFUSED` or exit 1 (it
   leaves the Funnel off); 0.6b should have ruled out every `REFUSED` cause. Then the phone check on mobile data
   (`REMOTE_SIGN_IN.md` step 4): `/remote-sign-in/` shows "Open the full link you were sent", `/admin/login` and
   `/healthz` do not load.
3. **Founder B ready, then start the sign-in** (dashboard `/admin/accounts`): only after the owner says Founder B is ready now,
   press **Sign in this account**, then **Start sign-in**. Pass: the screen shows Facebook's sign-in page. Stop: the
   start is refused (the address ends `?notice=DEVICE_NOT_ACTIVE`, `DEVICE_BUSY_SIGNING_IN`, `ACCOUNT_BUSY`,
   `SESSION_CHECK_OPEN` or `ACCOUNT_ALREADY_SIGNED_IN`, and the page says why in words), the screen still says "Waiting
   for the dealership computer" after 2 minutes, or it shows any page that is not `www.facebook.com/login/`.
4. **Make the link at once** (Accounts page): fill **Authorized by** (who, role, how, when; this is not the consent
   text), then **Make a remote sign-in link**. Copy it once. Note the "live until" time.
5. **The owner sends the link to Founder B at once** in a private message. Nobody else gets it; it is never pasted into the
   issue or the evidence.
6. **Founder B signs in himself** on his phone, his own two-factor code step included. Staff do not get the screen while his
   page is connected (the staff page says "The salesperson is using a remote sign-in link now"), so **staff cannot
   watch for a checkpoint**: a stop comes from what Founder B reports, or from the box's answers in items 8 and 9. On the
   Accounts row, ", in use" means the link was opened.
7. **Activation, only if 0.2's scope includes it** and every step 4 condition holds that day: step 4's items 3 to 5,
   here, while Founder B is signed into Facebook and **before** he presses **I'm signed in**. Otherwise skip this item.
8. **Finish:** Founder B presses **I'm signed in**, only once he sees his own home page. The box checks. Signed in: his page
   says "Done. You are signed in." and the row goes `READY`. Anything else: his page says "You are not signed in yet, or
   a different account is signed in", the sign-in stays open, and the cloud records the answer (audit
   `ENROLLMENT_NOT_SIGNED_IN_YET` with its `session_state`). That is a stop: Founder B does not press again.
9. **READY only when the identity check passes:** the account row shows `READY`, and a separate session check (the API
   call above) answers `session_state` `LOGGED_IN` with `account_status` `READY`. LOGGED_IN means `/me` landed on
   Founder B's own handle.
10. **Funnel off:** `bash remote-sign-in.sh off`, then `status` shows `OFF`. Do this even when all went well, before
    the window ends.

**Not a stop:** the code step of the two-factor sign-in Founder B set up himself, which he enters or approves himself, as
the words above say.

**Stop rules (any one ends the window):**

- **Founder B reports** any page other than his password and his own code step: a checkpoint or security check, "confirm
  it's you", a photo or ID request, a puzzle, a restriction or "account disabled" page, a code step he did not set up
  or does not recognise, or a page that is not plainly Facebook's.
- **The box answers** anything but signed in: "You are not signed in yet" after **I'm signed in** (item 8), or the
  session check of item 9 answering `CHALLENGED`, `WRONG_ACCOUNT`, `LOGGED_OUT` or no state. `CHALLENGED` means `/me`
  ended under `/checkpoint`, `/two_step_verification`, `/two_factor` or `/auth_platform` (`FACEBOOK_SIGN_IN.md`, "How
  READY is decided"). Because Founder B presses only on his home page, his own finished code step does not give it.
- **Staff see** the row show ", in use" before the owner sent the link, or Founder B says he never opened it (the wrong
  person has it); or anything is uncertain.
- Then: press **Cancel sign-in** (or **Turn off the link**), run `remote-sign-in.sh off`, and leave the account where
  the cloud put it (NEEDS_ATTENTION). **No retry** in this window and no second link. The owner decides any next try.
- **A link that ran out unused** is not a stop-rule case: the row never showed ", in use" and Founder B never got the
  screen. Only the owner may say, at the time, to start once more inside the same approved window and Funnel time (item
  3, then a new link). A link that was used falls under the stop rules.
- **Never type anything for Founder B**, never read his screen aloud, never import cookies, never answer a check for him
  (M10).

Evidence: the account create answer (no handle beyond what the cloud returns), the `remote-sign-in.sh` on, status and
off output, the history log lines, the session-check answer, and the times the link was made, the row showed ", in
use" and the row went `READY`. The cloud writes audit entries (`REMOTE_SIGN_IN_LINK_CREATED`,
`REMOTE_SIGN_IN_LINK_USED`, `REMOTE_SIGN_IN_LINK_REVOKED`, `ENROLLMENT_NOT_SIGNED_IN_YET`), but no admin-tool command or
staff page shows the audit log today, so they stay in the database and are not copied out. Never the link, a picture of
the screen, or anything Founder B typed.

---

## Step 3. Track B: restart proof. NOT RUN

`FACEBOOK_SIGN_IN.md` "Restart proof", on Founder B's account, after step 2 ended READY:

1. VM: `sudo systemctl restart meta-lister-worker.service`. Then the session check. Pass: `LOGGED_IN`, `READY`.
2. G10 host: `sudo virsh reboot meta-lister-vm`. When `systemctl is-active meta-lister-worker` is `active` again on the
   VM, the session check. Pass: `LOGGED_IN`, `READY`.

Stop: any other answer. The account leaves READY by itself; do not start a new sign-in without the owner. A session
check is refused while a sign-in or job is open (`ENROLLMENT_OPEN`, `ACCOUNT_BUSY`) or the box is offline
(`DEVICE_OFFLINE`, wait for the heartbeat). Evidence: both answers, with times.

---

## Step 4. Track C: real extension activation. BLOCKED (Cycle 3). NOT RUN

Blocked until Cycle 3 lands, on `staging/program`, with:
(doc-8: Cycle 3 landed at e520e54. This list predates D35, under which the Store 1.3.0 build driven through its own UI
is the listing path and the bridge build is the rollback path; check the list against D35 before using it.)

- the bridge build of the extension (no `bootAuto`, no `alarms`; `PILOT_DEALER_PILOT.md` section 3, E11), and its manifest
  read on the box shows no `alarms`;
- the pinned extension id and the activation page path;
- the extension loaded into Founder B's headed profile on the VM.

Then sgn-3's viewer control (built and on `staging/program`, SIMULATED only). Its buttons show only in an open
Facebook sign-in viewer, so activation can only happen **inside step 2's window**, while Founder B is signed into Facebook
and before he presses **I'm signed in**:

- **Same window (the only route today).** If every condition above holds on the window day, the owner chooses the scope
  "sign-in and extension activation" in 0.2, items 1 and 2 below are done before the window, and step 2 item 7 runs
  items 3 to 5 below.
- **A later window, after step 2 ended READY: BLOCKED, pending owner decision 3.** The cloud refuses a new sign-in for a
  `READY` account (`409 ACCOUNT_ALREADY_SIGNED_IN`, `src/cloud/services/enrollment.ts:165`, "owner decision 3 can change
  this"; open question 3 of `docs/superpowers/plans/2026-11-06-remote-enrollment.md`), and the dashboard says "This
  account is already signed in and working, so there is nothing to sign in." Until the owner decides, Founder B's
  activation waits for the next time his account needs a sign-in anyway. **Never push the account out of `READY` to get
  a viewer**: no `disable` then `enable-account`, no forced failed session check, no database edit.

1. Before the window, on the VM, a drop-in with
   `Environment=META_LISTER_EXTENSION_ACTIVATION_URL=chrome-extension://<pinned id>/<path>.html` (the file name is for
   Cycle 3's ops notes to fix), `daemon-reload`, restart. Pass: no `extension activation setting refused` line in
   `journalctl -u meta-lister-worker -o cat` when the sign-in starts.
2. Doc-4 checks again (step 0.11), the same day: the legacy auto scheduler must not be running.
3. In step 2's window, signed into Facebook, Founder B presses **Open the Dreidas extension** and types his own key on the
   extension's page. Nobody else types, reads or pastes it. (What the owner tells Founder B beforehand: the button, his own
   key, and to stop and tell the owner if the page refuses the key or is not the extension's page.)
4. **Pass:** the extension's page reports the key valid. Then **Back to Facebook sign-in**, then step 2 items 8 and 9
   (**I'm signed in**, `READY`, a session check `LOGGED_IN`).
5. **Stop:** the key is refused, the page is not the pinned one, or the tab goes back to sign-in by itself. Founder B
   presses **Cancel sign-in**; take nothing further, and step 2's stop rules apply. The owner decides.

Open: whether staff may see the screen while Founder B types his key (E13); with a remote link they cannot. The key is never
in evidence.

---

## Step 5. Tracks D and E: gated. BLOCKED. NOT RUN

| Step | Gate | What is missing | Approval it needs |
|---|---|---|---|
| 5a. Listing creation (track D) | O01, and Cycle 3's executor | No action kind to list through the extension; `OPEN_PLATFORMS` is `{'testmarket'}`, so a Facebook job is refused `PLATFORM_NOT_OPEN` | O01 opened by the owner, and the owner's written approval for each single publish, after doc-4's checks pass |
| 5b. Inquiry / inbox (track E) | O02 | No inbox capture code for Facebook anywhere; the adapter's inbox methods throw `PlatformNotSupportedError` | O02 opened by the owner |
| 5c. GHL for Founder B's leads (track E) | D31 | GHL stays off for real Marketplace traffic, and there is no real salesperson calendar (only the test calendar in `GHL_PILOT.md`) | The owner's D31 decision on the live workflow and AI policy, and a real calendar |
| 5d. Reply AI (track E) | ai-2 | No production reply AI; ai-2 is a provider contract only | The owner's approval of a production reply provider and policy |

None of these may be tried, stubbed against Facebook, or worked around on the day.

---

## Step 6. Dev PC off. NOT RUN

The supervisor and every Claude session on the Windows PC are development only.

1. On the PC, stop: the program supervisor, every Claude session, any SSH session or tunnel to cloudhost, the G10 or
   the VM (for example `ssh -N -L 127.0.0.1:18443:127.0.0.1:8443 …`), and any staff browser tab on the dashboard. Then
   shut the PC down.
2. Wait at least 30 minutes.
3. From a device that is **not** the PC (a laptop or phone on the LAN), check:
   - the G10 worker heartbeat: on cloudhost `bash ~/meta-lister-pilot/admin.sh devices` shows
     `dev_0mw6bg93a33385620bb2d1b82` with a `last_seen_at` under a minute old, taken after the PC went off;
   - the cloud dashboard on the LAN: `https://<lan-ip>:8443/admin/login` loads in a browser that trusts the pilot CA;
   - Founder B's profile still READY: the session check answers `LOGGED_IN` (only if step 2 ended READY).
4. **Pass:** all three. **Stop:** any one fails: something still depends on the PC. Write down what, and turn the PC
   back on only to find out.

---

## Step 7. Evidence and the morning report. NOT RUN

A new folder, never an older one: `00_COMMAND_CENTER/evidence/<date>-founder-b-live-acceptance/`.

```text
00-approvals.md            the filled approval lines (0.1, 0.2), and where O06 and D24 are recorded (no personal data)
01-preconditions.txt       outputs of 0.5, 0.6, 0.8, 0.10; 0.11 with ids only
10-release/                PILOT_RELEASE step 7's files for <SHA7>, the cloud.env names, both drop-ins,
                           the self-check output, the headed inbox checks, restart and reboot results
20-founder-b-window/           account create answer, remote-sign-in.sh on/status/off, audit entries, session check
30-restart-proof.txt       both session-check answers, with times
40-activation.txt          NOT RUN until Cycle 3; then the setting check and pass/stop result (never the key)
60-dev-pc-off.txt          the three checks with times
results.md                 the table below
```

Before the folder leaves cloudhost: `bash ~/meta-lister-pilot/scan.sh <folder>` (the evidence secret scan,
`PILOT_CLOUD.md`) exits 0 and prints `no secrets found in 1 folders`, and a note says no link, key, password, cookie, token, screen picture or `identity.json` is in it.

The morning report (`results.md`). Use only PASS, FAIL, BLOCKED or NOT RUN. Say for each result where it ran (a named
real host, or TESTMARKET, SIMULATED, STUB or REHEARSAL), and never count one kind as the other:

| Track | Status | Evidence | Gate or reason |
|---|---|---|---|
| A. Headed-runtime acceptance | NOT RUN | | Cycle 2 PR #108 not merged; rel-6 pending (doc-8: integrated 92996e1 and 531b95c) |
| B. Remote Facebook sign-in | NOT RUN | | Owner approvals 0.1–0.4; track A |
| B. Restart proof | NOT RUN | | Step 2 READY first |
| C. Real extension activation | BLOCKED | | Cycle 3 bridge build, pinned id, loaded in the headed profile; only in step 2's window (a later one needs owner decision 3) |
| D. Listing creation | BLOCKED | | O01; Cycle 3 executor; per-publish approval |
| E. Inbox integration | BLOCKED | | O02 |
| E. GHL for real traffic | BLOCKED | | D31; no real salesperson calendar |
| E. Reply AI | BLOCKED | | ai-2: no production reply AI (doc-8: ai-2b 5021adc and ai-5 266d1cb integrated, SIMULATED; no live reply AI) |
| Dev PC off | NOT RUN | | Tracks A and B first |
