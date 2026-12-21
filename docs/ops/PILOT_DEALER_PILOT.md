# Pilot Dealer pilot pack

Status: **testmarket only**. Every result this page leads to is TESTMARKET, SIMULATED, STUB or REHEARSAL until O01 and
O02 open (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:48-49`). Nothing here is LIVE. `OPEN_PLATFORMS` is still
`{'testmarket'}` (`src/cloud/services/jobs.ts:223`).

Owner directive, 2026-11-15: while the owner sleeps there is no G10 deployment, no public sign-in route (Tailscale
Funnel stays off), no sign-in to Founder B's account, no listing and no buyer message. Every host step below is **NOT RUN**.

This page holds no key, token, password, email address or phone number, and never should. Where a value is needed, it
shows a placeholder in angle brackets.

## How to read the citations

Every fact cites `path:line`. Three repositories:

| Prefix | Repository | Revision read |
| --- | --- | --- |
| (none) | this platform repo | `staging/program` at `d10f0b5` |
| `app:` | dreidas-app (license, dashboard, Supabase migrations), read-only clone | `master` at `85d5322` |
| `ext:` | dreidas-market-lister (the Market Lister extension), read-only clone | `auto-posting` at `015cbdb` (version 1.3.0) |

**Status update 2026-11-19 (task doc-8).** The platform citations are still at `d10f0b5`. Since then
`DECISIONS_AND_NONNEGOTIABLES.md` has grown, with D34–D41 added, so its line numbers have shifted: look a decision up by
its id. `OPEN_PLATFORMS` is now defined at `src/cloud/services/pilot-gate.ts:29`, and `PLATFORM_NOT_OPEN` is at `:115`.
Items this page called NOT BUILT that have since been integrated into `staging/program` are marked "doc-8" below,
each with its sha. Shas come from the supervisor's status, read 2026-11-20 01:38Z.

`app:` migration paths are short for `app:supabase/migrations/<file>`. **UNVERIFIED** marks a claim that no file proves,
followed by how to check it. In particular, the migrations say what master would build. **What production runs is
UNVERIFIED** until the read-only checks in section 2.4 are run.

---

## 1. The three credentials

Three different secrets are involved. They are issued by different systems, open different things, and are never
interchangeable. The table follows `docs/ops/REMOTE_SIGN_IN.md:12-17`, extended with what the other repos show.

| | Credential | Issued by | What it opens | Where it lives | Who types it |
| --- | --- | --- | --- | --- | --- |
| (a) | **Extension access key** (`dml_` followed by 26 characters, `app:0001_access_keys.sql:7-20`) | dreidas-app dashboard, app.dreidas.example. Not handled by this cloud (`docs/ops/REMOTE_SIGN_IN.md:15`). | The extension's own features: validation, the car registry, descriptions, photo edits (`ext:src/background/validateKey.ts:46-56`, `ext:src/background/registry.ts:59`, `ext:src/background/describe.ts:78`, `ext:src/background/editPhoto.ts:299`). Nothing on this platform. | Supabase `access_keys.key`, stored **in plaintext** (`app:0001_access_keys.sql:24`). In the browser, `chrome.storage.local` under `license` (`ext:src/lib/license.ts:15`, `:157`, `:168`). | Founder B only, on the extension's activation page in the G10 browser (section 2). |
| (b) | **G10 device pairing code** | This cloud, `/admin/devices` (`docs/ops/REMOTE_SIGN_IN.md:16`) | Pairs one box with one dealership, once, within 15 minutes (`docs/ops/REMOTE_SIGN_IN.md:16`). | Used once. Done for the pilot box `dev_0mw6bg93a33385620bb2d1b82` "g10-lot-box-1" (`00_COMMAND_CENTER/evidence/2026-11-15-pilot-release-dd94631/03a-idle-check.txt:3`, on branch `evidence/pilot-release-dd94631-2026-11-15`). | An admin, once. |
| (c) | **Remote sign-in link** | An admin, on this cloud's Accounts page (`docs/ops/REMOTE_SIGN_IN.md:17`) | One person, one account, one open sign-in, for 30 minutes (at most 60) (`docs/ops/REMOTE_SIGN_IN.md:17`). | Only a sha256 hash is kept (`docs/ops/REMOTE_SIGN_IN.md:30-31`, `:33-34`). | The salesperson opens it. Nobody enters the password for them and nobody imports cookies (`docs/ops/REMOTE_SIGN_IN.md:92`). |

Not a fourth credential, but held apart in the same way: the GHL private-integration token. It lives in a file outside
the repo and is never pasted anywhere (`docs/ops/GHL_PILOT.md:55-66`, D32 at
`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:41`). The worker and the VM never hold a GHL credential
(`docs/ops/GHL_PILOT.md:49`).

Facts about (a) that matter for the pilot:

- The key goes out with almost every extension request, not just the validate call. It is sent as `p_key` to
  `validate_access_key` and `key_refusal` (`ext:src/background/validateKey.ts:67`, `:82`), `record_fill`
  (`ext:src/background/registry.ts:110-111`), `mark_posted`/`clear_post` (`ext:src/background/registry.ts:137`),
  `sold_listings`/`confirm_listing_down` (`ext:src/background/sold.ts:27`, `:63`), the `describe` and `edit-photo` edge
  functions (`ext:src/background/describe.ts:78`, `ext:src/background/editPhoto.ts:299`), and as `key` to `card-link`
  (`ext:src/background/cardLink.ts:32`).
- Every one of these goes to the same `SUPABASE_URL` (`ext:src/background/validateKey.ts:47`,
  `ext:src/background/registry.ts:59`, `ext:src/background/cardLink.ts:24`).
- The comment in `ext:src/lib/license.ts:12-13` says the key is never sent anywhere but the validate call. **That comment
  does not match the code above.** It is the extension owner's repo, so this is reported, not fixed here.
- The platform repo has no code that calls Supabase. This page's SQL is for a person reading Supabase Studio, not for
  any script.

---

## 2. The access-key rule and issuance procedure

### 2.1 The rule

**Founder B keeps his existing internal Pilot Dealer key.**

- An internal key validates. `key_allowed` checks only `active` and billing: free, a trialing or active subscription, or
  paid with free fills left. It has **no `internal` clause** (`app:0023_first_car.sql:20-29`).
- `validate_access_key` accepts exactly the keys `key_allowed` accepts (`app:0029_bg_per_car.sql:65-67`).
- The internal flag keeps the legacy scheduler (`auto_plan_day`) away from the key, but only indirectly. The chain:
  - `store_auto_key` answers "no row" for an internal key (`app:0025_auto_posting.sql:958-968`).
  - `store_set_key_auto` therefore returns false and never sets `auto` (`app:0025_auto_posting.sql:1048-1060`).
  - In master's migrations, `store_set_key_auto` is the only place that writes `access_keys.auto`
    (`app:0025_auto_posting.sql:1057`). The column defaults to false (`app:0025_auto_posting.sql:54`).
  - The planner loops only over keys `where auto and auto_consented_at is not null`
    (`app:0025_auto_posting.sql:335`).
- `auto_live`, `key_auto_on` and `auto_plan_day` do **not** check `internal` themselves
  (`app:0025_auto_posting.sql:174-185`, `app:0029_bg_per_car.sql:31-51`, `app:0025_auto_posting.sql:326-335`). So a key
  whose `auto` was set before it was marked internal, or set by raw SQL, would still be planned. The read-only check in
  2.4 must therefore show `auto = false` on Founder B's key, not just `internal = true`.

**A new Free key is needed only if one of these is true:**

1. Founder B's key is inactive (`active = false`).
2. Founder B does not know or cannot find his key.
3. His key is neither Free nor subscribed: `key_allowed` is false for it (`app:0023_first_car.sql:20-29`).

### 2.2 Issuance procedure (only if 2.1 says a new key is needed)

On the dreidas-app dashboard, signed in as dreidas-app staff:

1. Open the store **Pilot Toyota of Fairview**, dealer id `pilottoyotaoffairviewtx`
   (`app:0006_dealers_and_sites.sql:30`).
2. Open the **Reps** tab (`app:dashboard/src/copy.ts:118`).
3. Choose **Issue a key** (`app:dashboard/src/copy.ts:151`).
4. Choose **Free** (`app:dashboard/src/copy.ts:551`). Staff must choose Free or Paid: with no choice the call fails
   with "choose who pays" (`app:0023_first_car.sql:237-241`). A key a manager issues is always Free, and a manager can
   issue only while the store's `managers_issue_keys` is on (`app:0023_first_car.sql:249-254`). `store_issue_key`
   writes `billing` explicitly on every new key (`app:0023_first_car.sql:262-263`). It never relies on the column
   default, which is **paid** for new rows: 0018 filled the rows that existed then with free (`app:0018_billing.sql:15`)
   and then set the default to paid (`app:0018_billing.sql:16`), so "a forgotten choice is a key that needs a card"
   (`app:0018_billing.sql:10-13`).
5. Deliver it with **Make a one-time link** (`app:dashboard/src/copy.ts:378`). The link shows the key once, then stops
   working. If nobody opens it, it expires in 72 hours (`app:dashboard/src/copy.ts:210-212`,
   `app:0015_dealer_dashboard.sql:926`). How the link works:
   - It is built from 32 random bytes.
   - Only its sha256 hash is stored (`app:0015_dealer_dashboard.sql:905-929`, `:1041`).
   - There is one live link per key (`app:0015_dealer_dashboard.sql:918-929`).
   - Expired links are deleted after 7 days (`app:0015_dealer_dashboard.sql:1094`).
6. Send the link to Founder B through the store's own channel. **Never send the key itself.**

The two other buttons, for a key that already exists:

- **Send key again** sends a new one-time link for the same key (`app:dashboard/src/v2/copy.ts:61-62`,
  `app:0038_manager_keys.sql:55-73`).
- **Replace key** issues a new key, and the old one stops working (`app:dashboard/src/v2/copy.ts:63`,
  `app:0038_manager_keys.sql:29-53`).
- **Neither works for an internal key.** Both raise "no such key" for an internal key, staff included
  (`app:0038_manager_keys.sql:38-39`, `:60-61`). So if Founder B has lost his internal key, the only path is a new Free key
  through **Issue a key**.

A newly issued key is **not** internal unless staff mark it with `admin_set_key_internal`
(`app:0015_dealer_dashboard.sql:359`, `:564-574`; the dashboard note is "Hidden from managers and the leaderboard",
`app:dashboard/src/v2/copy.ts:71`). A store manager could switch `auto` on for a non-internal key
(`app:0025_auto_posting.sql:1048-1060`). For such a key, the remaining safeguard is `auto_global.enabled = false` plus
Pilot Dealer's `auto_settings` being unavailable or disabled (`app:0025_auto_posting.sql:174-185`, `:393-409`).

**OWNER DECISION:** mark any newly issued key internal. Recommended, because it closes the manager path above.

### 2.3 Where the key may and may not appear

- **Never** in chat, a ticket, an issue, a pull request, git, a log, this platform's dashboard, or a screenshot. The
  `key` column is never selected (see 2.4).
- **Only Founder B types it.** He types it into the extension's activation field ("Enter the access key Dreidas gave you.",
  `ext:src/panel/format.ts:175`), in the G10 browser, during the supervised activation step (sgn-3).
  - Nobody reads it aloud to an operator.
  - Nobody pastes it on his behalf.
- **The key does pass through the cloud.** Founder B is remote, so he reaches the G10 browser only through the cloud relay
  of the remote sign-in screen: pictures out, clicks and keys in (`docs/ops/FACEBOOK_SIGN_IN.md:11-13`,
  `docs/ops/REMOTE_SIGN_IN.md:19-21`). Every character of the key he types travels as a keystroke through the cloud
  relay to the browser, the same way his Facebook password does (`docs/ops/FACEBOOK_SIGN_IN.md:168-170`). Keystrokes
  and screen pictures are held in memory only: they are never written to the database, a log or a file
  (`docs/ops/FACEBOOK_SIGN_IN.md:170`; "typed text and screen pictures are never logged or stored",
  `docs/ops/REMOTE_SIGN_IN.md:59-60`).
  - The activation field is a plain text field, not a password field (`ext:src/panel/view/screens.ts:29-35`). So the
    key is readable on the screen while it is typed, and on the key screen it shows a stored key again
    (`input.value = storedKey`, `ext:src/panel/view/screens.ts:35`). If the remote screen shows that field, the screen
    pictures carry the key too, held in memory only like the keystrokes.
  - While the link page is connected, staff do not get the screen (`docs/ops/REMOTE_SIGN_IN.md:41`). Whether the
    sgn-3 step keeps that rule is **UNVERIFIED**: check it in sgn-3's code and tests (doc-8: sgn-3 is now built, see
    the next item).
- **sgn-3 is NOT BUILT** on `staging/program` at `d10f0b5`, so how the activation page reaches a remote person is
  **UNVERIFIED** until it is built and tested. The owner directive forbids running it tonight.
  - doc-8 correction: sgn-3-extension-activation-page has since been integrated at 2e147bb. It is SIMULATED with
    made-up extensions and the local Facebook fake. It is off unless the worker has
    `META_LISTER_EXTENSION_ACTIVATION_URL`.
  - The follow-up sgn-4-activation-nav-budget is integrated at c265aec.
  - Activation with the real extension and Founder B's key is NOT RUN.
  - In window W4 the owner's own licence carried over from bridge 1.4.3 to the Store build without being entered again
    (session 98 report, 2026-11-19, LIVE COMPONENT).
- To take a key off the browser, use the panel's remove-key control (`ext:src/panel/main.ts:490`), which clears
  `license` (`ext:src/lib/license.ts:184`).

### 2.4 Read-only checks in Supabase Studio (production state is UNVERIFIED)

Nobody has run these. They are **select-only**: they never select `access_keys.key`, never call an `auto_*` RPC, never
call `validate_access_key`, and change nothing. Run them in the Supabase Studio SQL editor, as a person signed in to the
dreidas-app project. Paste the results, with ids only and no key, into the pilot issue.

```sql
-- 1. The global legacy-scheduler switch. Expected: enabled = false.
select enabled, updated_at from public.auto_global;

-- 2. Pilot Dealer's store switches. Expected: no row, or available = false and enabled = false.
select dealer_id, available, enabled, paused_at, paused_reason, updated_at
  from public.auto_settings
 where dealer_id = 'pilottoyotaoffairviewtx';

-- 3. Founder B's key flags, without the key column.
--    Expected: active = true, internal = true, auto = false, auto_consented_at null,
--    and billing = 'free' (or a trialing/active subscription).
select id, rep_name, dealer_id, active, billing, internal, auto,
       auto_consented_at, auto_started_at, free_fills, free_fills_used, last_seen_at
  from public.access_keys
 where dealer_id = 'pilottoyotaoffairviewtx'
   and rep_name ilike '<Founder B''s rep name>%';

-- 4. Any subscription on that key (only matters if billing is not 'free').
select key_id, status from public.subscriptions where key_id = '<id from query 3>';

-- 5. Which migrations production has applied.
--    UNVERIFIED that the project records migrations in this table; if it does not exist, read the
--    migration history in the Supabase dashboard instead.
select version, name from supabase_migrations.schema_migrations order by version;

-- 6. Production's validate_access_key body. Compare it with app:0029_bg_per_car.sql:60-82.
select pg_get_functiondef('public.validate_access_key(text)'::regprocedure);

-- 7. key_allowed's body. Expected: the same as app:0023_first_car.sql:20-29, with no internal clause.
select pg_get_functiondef('public.key_allowed(uuid)'::regprocedure);

-- 8. Pilot Dealer's site. The platform column defaults to 'dealercom' (app:0010_site_platform.sql:11-13);
--    production's value is UNVERIFIED.
select * from public.dealer_sites where dealer_id = 'pilottoyotaoffairviewtx';
```

**Why query 6 matters.** `app:0029_bg_per_car.sql:7-16` warns that production's `validate_access_key` is not master's:
it is 0025's, from the `auto-posting` branch. So the function production actually runs is **UNVERIFIED** until query 6
is compared.

**Session 98 note: what activation writes.**

- `validate_access_key` is `security definer`. On a valid key it runs
  `update access_keys set last_seen_at = now() where key = p_key and key_allowed(id)` (`app:0029_bg_per_car.sql:60-67`).
- So Founder B's activation causes exactly the same `last_seen_at` write that the extension already makes for every user
  who validates. It is not a new kind of write. `last_seen_at` already exists (`app:0001_access_keys.sql:31`).
- `key_refusal` is `stable`, a read-only select (`app:0023_first_car.sql:192-207`, first added in
  `app:0022_key_refusal.sql:13`).
- The platform itself never calls Supabase. Its only contact is a person reading Studio with the queries above.

---

## 3. ADR: single-scheduler authority

**Status:** proposed, docs only. **Decision owner:** the owner. **Date:** 2026-11-15.

### Context

Two systems could decide when a car is listed for Founder B:

- the platform cloud's job pipeline;
- dreidas-app's legacy auto-posting scheduler. That scheduler is the `auto-plan-day` cron at 13 minutes past every hour
  (`app:0025_auto_posting.sql:355`), which plans for every key with `auto` and consent (`app:0025_auto_posting.sql:335`).
  The extension's pilot build then acts on the plan through `auto_next` and `auto_slot_result`
  (`ext:src/background/auto/rpc.ts:40-55`).

Two schedulers means two side-effect ledgers and the risk of a double listing. A double listing is exactly what the
platform's attempt ledger exists to prevent: no blind external retries, and reconciliation of unknown outcomes
(CLAUDE.md, "Permanent scalability contracts").

### Decision

1. **The platform cloud is the only scheduler and the only side-effect ledger** for the Pilot Dealer pilot. It provides:
   - a signed job in a versioned command envelope;
   - a durable attempt ledger, written before the action;
   - VERIFY by reading the result back;
   - no retry of an UNKNOWN outcome: it is reconciled by a person;
   - per-account pause and stop controls (`docs/ops/PILOT_OPERATIONS.md:250-262`; on the cloudhost cloud one account
     cannot yet be turned off, so revoke the box instead, `docs/ops/PILOT_OPERATIONS.md:252-256`);
   - consent recorded before any real sign-in (section 5).
2. **The extension is an executor only.** It is driven through Cycle 2's bridge, in a *bridge build* that has no
   `bootAuto` and no `alarms` permission.
   - The store build already has neither: it uses `sw.ts`, which never imports `./auto`
     (`ext:manifest.config.ts:68-69`), with permissions `storage`, `scripting` and `sidePanel` only
     (`ext:manifest.config.ts:21`).
   - The pilot build is the one that adds `alarms`, `notifications` and `tabs` (`ext:manifest.config.ts:92`) and calls
     `bootAuto` (`ext:src/background/sw.pilot.ts:5-8`). **The pilot build is never loaded for Pilot Dealer.**
   - The `sw.bridge.ts` bridge build is a **proposal only**. No `sw.bridge.ts` exists in the extension repo, and the
     extension has no bridge code (no `bridge` match under `ext:src/`). No committed platform branch holds it.
   - Cycle 2's bridge is read-only by design: ping, version, read_state. "Cycle 2 has no action kinds"
     (`docs/specs/CYCLE2_DEEPSEEK_IMPLEMENTATION_PROMPT.md:362`, under ADR-07 at
     `docs/specs/CYCLE2_GRAPHICAL_BROWSER_RUNTIME.md:357`, both on the Cycle 2 branches such as
     `origin/task/cycle2-graphical`, not on `staging/program`).
     `src/worker/extension/` does not exist on `staging/program` at `d10f0b5`.
3. **dreidas-app keeps two jobs, and only these:**
   - license validation (`validate_access_key`);
   - a *secondary* record of fills and posts: `record_fill`, `mark_posted` and `clear_post`
     (`ext:src/background/registry.ts:110-111`, `:137`; `app:0023_first_car.sql:128`). This record is never the source
     of truth for whether a listing exists. The platform's VERIFY read is.
4. **`auto_global.enabled` stays false**, and **no `auto_*` RPC is ever called** for the pilot: `auto_status`,
   `auto_consent`, `auto_pause`, `auto_resume`, `auto_next`, `auto_slot_result`, `auto_snapshot`, `auto_inbox_sync`,
   `auto_inbox_result` (`ext:src/background/auto/rpc.ts:40-55`). Only the pilot build calls them.

### The two switches

Both must be off, and both are checked read-only (section 2.4, queries 1 to 3), before any publish step is even
proposed.

| Switch | Where | Off means | Who can turn it on |
| --- | --- | --- | --- |
| Global auto-posting | `auto_global.enabled`, default false (`app:0025_auto_posting.sql:16-21`) | `auto_live` and `auto_status` answer off for every key (`app:0025_auto_posting.sql:174-185`, `:393-409`) | Admin only, through `admin_set_auto_global` (`app:0025_auto_posting.sql:1383-1388`, WHERE fixed in `app:0026_auto_global_where.sql:14-18`) |
| Per-key auto | `access_keys.auto`, default false (`app:0025_auto_posting.sql:54`); the planner also needs `auto_consented_at` (`app:0025_auto_posting.sql:335`) | The planner skips the key (`app:0025_auto_posting.sql:335`) | A store manager, through `store_set_key_auto`, and never for an internal key (`app:0025_auto_posting.sql:958-968`, `:1048-1060`) |

The store level adds a third gate under these two: `auto_settings.available` and `.enabled`, both default false
(`app:0025_auto_posting.sql:28-46`).

### Read-only checks required before any publish

All of these must pass and be pasted into the pilot issue:

1. `auto_global.enabled = false` (query 1).
2. No Pilot Dealer `auto_settings` row, or `available = false` and `enabled = false` (query 2).
3. Founder B's key: `internal = true`, `auto = false`, `auto_consented_at` null (query 3).
4. Production's `validate_access_key` and `key_allowed` bodies match what this page assumes (queries 6 and 7).
5. The extension loaded in the G10 browser is the store build or the bridge build. Its manifest must not list `alarms`.
   **UNVERIFIED** until someone reads the loaded extension's manifest on the box. That step is NOT RUN.
6. The owner's written approval for that single publish (O01, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:48`).

### Status update 2026-11-19 (doc-8; this ADR text above is kept as written on 2026-11-15)

This ADR predates D34 (2026-11-16) and D35 (2026-11-17). The facts that have changed:

- **Bridge build.** The bridge build now exists. D34 lets the restricted bridge build run as a `MarketplaceAdapter`,
  and the platform's side is `src/worker/extension/` (`bridge.ts`, `provider.ts`, `spec.ts`, `production_spec.ts`).
  Cycle 3 (PR #116) was integrated at e520e54 by mrg-116-extension-adapter. The statement "`src/worker/extension/`
  does not exist" is true only at `d10f0b5`.
- **Listing path.** D35 makes the original Store 1.3.0 build, driven through its own UI by the G10 operator, the
  listing path. The D34 bridge build stays as the rollback path. The Store-UI operator was integrated at 3587ef2
  (mrg-135-store-ui-operator) and deployed in window W4 (session 98 report, 2026-11-19). No live publish has run.
- **The rule is unchanged.** The single-scheduler decision still stands: D34 and D35 both keep the cloud job ledger and
  the worker's attempt ledger as the only driver, and the extension's own scheduler stays excluded.
- **Facebook jobs.** `OPEN_PLATFORMS` is still `{'testmarket'}` (`src/cloud/services/pilot-gate.ts:29`). A Facebook
  job passes only through the pil-3 owner-approval gate, integrated at 5d9a573.

### Status

- **Cycle 3, the action kinds that would let the platform drive a listing through the extension, is NOT BUILT.**
  (doc-8: obsolete; integrated at e520e54, see the status update above.) It is
  planned after Cycle 2, once the owner defines it (`docs/plans/BROWSER_CYCLES_INTEGRATION_PLAN.md:184`).
- **A Marketplace listing is BLOCKED.** It needs O01 open and the owner's approval for each publish
  (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:48`). `OPEN_PLATFORMS` is `{'testmarket'}`, and a job for any
  other platform is refused with `PLATFORM_NOT_OPEN` (`src/cloud/services/jobs.ts:223`, `:231`).

### Consequences

- The platform's ledger alone can say whether a car was listed. dreidas-app's posted marks are advisory.
- If the owner ever wants dreidas-app's scheduler instead, this ADR has to be replaced, not worked around. Running both
  is not allowed.

---

## 4. Pilot Dealer onboarding mapping

### 4.1 Identity mapping

| Concept | dreidas-app | This platform | Value / status |
| --- | --- | --- | --- |
| Dealership | `dealers.id` `pilottoyotaoffairviewtx`, name "Pilot Toyota of Fairview" (`app:0006_dealers_and_sites.sql:30`) | `dealership_id` `dlr_<...>` (prefix from `src/shared/ids.ts:4-6`) | **UNVERIFIED.** No Pilot Dealer dealership id is recorded in any file read. Read it with `admin` status or on `/admin`. |
| Tenant | none (dreidas-app has no tenant) | `tenant_id` `ten_<...>` (`src/shared/ids.ts:4-6`, `src/cloud/migrations/0001_init.ts:78-93`) | **UNVERIFIED.** Same as above. |
| Inventory site | `dealer_sites` origin `https://www.pilot-toyota.example` (`app:0006_dealers_and_sites.sql:54-55`) | Not stored at `d10f0b5`. The platform did not read dealer inventory then. (doc-8: it now has an inventory source and sync engine: inv-4 da4f73f and inv-5 d48752c. It also has the Store source check str-1 31dcdbb and the DDC siteId probe str-2 534f85c. The Pilot Dealer source is created only with the D24 note. In W4, S1, the read-only vehicle-page check, PASSED; session 98 report, 2026-11-19.) | Site platform: migration 0006 calls the seeded sites "Dealer.com sites" (`app:0006_dealers_and_sites.sql:2`), and the column defaults to `dealercom` (`app:0010_site_platform.sql:11-13`). Production value **UNVERIFIED** (query 8). |
| Box | none | `device_id` `dev_0mw6bg93a33385620bb2d1b82` "g10-lot-box-1", ACTIVE (`.../03a-idle-check.txt:3`, evidence branch) | Paired. |
| Salesperson | `access_keys` row for Founder B, internal (section 2) | `accounts` row (`src/cloud/migrations/0001_init.ts:78-93`) with `platform`, `external_handle` and `status` | **Not created.** The only accounts on the box are TEST accounts sam.seller and riley.lot (`.../03a-idle-check.txt:4-5`). Founder B's account is created only after O06 and written consent (section 5). |
| Car facts | year, make, model, trim, stock, mileage, condition, url (`ext:src/lib/carFacts.ts:12-21`) | Job payload, testmarket only | No Pilot Dealer car is sent to any platform job. |
| CRM | none | GHL location, pipeline, stages, custom field and test calendar (`docs/ops/GHL_PILOT.md:76-87`) | IDs are recorded in `GHL_PILOT.md`, not repeated here. GHL stays off for real Marketplace traffic (D31, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:40`). |
| Authorization | none | `authorization_note`: name, role, date (D24, `docs/ops/DEALERSHIP_ONBOARDING.md:18`) | **Not recorded.** Without it the source is not created (`docs/ops/DEALERSHIP_ONBOARDING.md:18`). |

### 4.2 Order of steps (all NOT RUN tonight)

1. Run the read-only checks in section 2.4 and paste the results, with ids only, into the pilot issue.
2. Have the owner approve the section 5 notice wording (O06). Founder B gives written consent.
3. Record the D24 authorization note for Pilot Dealer (`docs/ops/DEALERSHIP_ONBOARDING.md:18`).
4. Create Founder B's platform account on the paired box. Its status starts as `PENDING_ENROLLMENT`
   (`src/cloud/migrations/0001_init.ts:87-88`).
5. Founder B activates the extension with his own key (section 2.3, sgn-3, NOT BUILT; doc-8: sgn-3 is integrated at
   2e147bb and SIMULATED only; activation with the real extension is NOT RUN).
6. The supervised sign-in through the remote sign-in link (`docs/ops/REMOTE_SIGN_IN.md`). This needs the owner's
   approval for the route: Funnel stays off tonight.
6a. Before Founder B's first post: Founder B opens Marketplace > Selling on his own phone or computer and, if Facebook asks
   'Confirm your identity', completes it himself. The box does not post for that account until the Selling page shows no
   such notice (the first live listing was accepted but held by Facebook for this reason). Open: the box cannot yet detect
   the notice (task str-9).
7. GHL linking, only in the CLI order of `docs/ops/DEALERSHIP_ONBOARDING.md:68-76` (`ghl-link-create`,
   `ghl-link-map`, `ghl-link-token`, `ghl-link-verify`; `ops/tools/meta-lister-admin.mjs:263-294`).
8. Testmarket rehearsal only. No Marketplace listing (section 3, Status).

### 4.3 External decisions

| # | Decision | Owner | Gate / reference | Status |
| --- | --- | --- | --- | --- |
| E1 | Approve the consent and retention wording in section 5 | Owner | O06 (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:53`, `docs/ops/DEALERSHIP_ONBOARDING.md:17`) | OPEN |
| E2 | Founder B's written consent before the real sign-in | Founder B | O06 | OPEN |
| E3 | Pilot Dealer's authorization note: who authorized, role, date | Pilot Dealer management, recorded by an admin | D24 (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:33`, `docs/ops/DEALERSHIP_ONBOARDING.md:18`) | OPEN |
| E4 | Marketplace publishing for the pilot, approved per publish | Owner | O01 (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:48`) | BLOCKED |
| E5 | Marketplace inbox and replies | Owner | O02 (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:49`) | BLOCKED |
| E6 | GHL for real Marketplace traffic: the live workflow and AI policy | Owner | D31 (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:40`) | OPEN |
| E7 | Public sign-in route (Tailscale Funnel or another) for step 6 | Owner | Owner directive 2026-11-15 | OFF tonight |
| E8 | Mark a newly issued Pilot Dealer key internal (section 2.2) | Owner, carried out by dreidas-app staff | `app:0015_dealer_dashboard.sql:564-574` | OPEN, only if a new key is needed |
| E9 | How long a withdrawn salesperson's browser profile, and any snapshot taken while they were signed in, may be kept (section 5) | Owner | O06; `docs/ops/PILOT_OPERATIONS.md:258` | OPEN |
| E10 | Keep `auto_global` false and Pilot Dealer `auto_settings` unavailable for the whole pilot | dreidas-app staff | Section 3 | To be confirmed by the read-only queries |
| E11 | Approve the bridge build (no `bootAuto`, no `alarms`) as the only build loaded on the G10 | Owner and the extension owner | Section 3; proposal NOT BUILT (doc-8: the bridge build exists, owner decision D34; D35 makes the Store build the listing path and keeps the bridge build as rollback) | OPEN |
| E12 | Whether a snapshot is ever taken while Founder B is signed in without telling him first. Today's procedures snapshot before every change and every release (`docs/ops/PILOT_OPERATIONS.md:71`, `docs/ops/PILOT_RELEASE.md:166-182`) | Owner | O06 | OPEN |
| E13 | Whether staff may see the G10 screen while Founder B types his access key in sgn-3 (section 2.3) | Owner | sgn-3, NOT BUILT (doc-8: integrated at 2e147bb, SIMULATED) | OPEN |

---

## 5. DRAFT consent and data-retention notice for Founder B

> **DRAFT. Not approved. Do not send.** O06 is open (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:53`). The owner
> approves the wording, and Founder B's **written** consent is required before the real sign-in (consent before any real
> sign-in: `docs/ops/DEALERSHIP_ONBOARDING.md:17`; that it is written: the owner directive of 2026-11-15). Every
> sentence below is backed by the citation in its brackets, or marked UNVERIFIED, NOT BUILT or OWNER DECISION. Remove
> the brackets only when the owner approves the final text.

---

**Dreidas pilot at Pilot Toyota of Fairview: what we keep, and what you agree to**

Founder B, this explains what the Dreidas pilot does with your Facebook sign-in and your Market Lister key. It is a pilot:
nothing is listed on Marketplace for you until the owner of Dreidas approves each listing
[O01, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:48`; `src/cloud/services/jobs.ts:223`].

**Your Facebook sign-in**

- You sign in yourself, through a one-time link that works for one person and one account, for 30 minutes by default
  and at most 60 [`docs/ops/REMOTE_SIGN_IN.md:17`, `:46`].
- Nobody types your password for you, and nobody copies your cookies [`docs/ops/REMOTE_SIGN_IN.md:92`].
- You type your password yourself. It travels as keystrokes through our cloud relay to the browser on the box, and is
  stored nowhere by Meta Lister [`docs/ops/FACEBOOK_SIGN_IN.md:168-170`].
- The pictures of the screen and your keystrokes pass through our cloud's memory only. They are never written to a
  database, a log or a file [`docs/ops/FACEBOOK_SIGN_IN.md:170`; `docs/ops/REMOTE_SIGN_IN.md:59-60`].

**What we keep**

- Your Facebook session (its cookies and site data) is kept in one browser profile for your account, on the
  dealership's Dreidas box, inside its virtual machine only [`docs/ops/FACEBOOK_SIGN_IN.md:168-169`, `:171-172`;
  `docs/ops/G10_DAY1_RUNBOOK.md:400`, `:433-436`].
- The profile folder belongs to the Dreidas worker's own system account, and only that account can open it
  [`docs/ops/G10_DAY1_RUNBOOK.md:239-242`]. A person with administrator (sudo) rights on the box's virtual machine can
  also read it [`docs/ops/G10_DAY1_RUNBOOK.md:430-431`, which lists the profile files with sudo]. A person with
  administrator rights on the box itself controls the virtual machine and its snapshots
  [`docs/ops/PILOT_RELEASE.md:172-179`].
- The box's disk is not encrypted, so your session is protected only by where the box stands
  [D23, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:32`].
- A snapshot (a saved copy of the box's virtual machine) taken while you are signed in also contains your session.
  A snapshot taken before you sign in, or after your profile is deleted, does not
  [`docs/ops/FACEBOOK_SIGN_IN.md:171-172`]. Snapshots stay on the box and are never copied anywhere else
  [`docs/ops/G10_DAY1_RUNBOOK.md:517-518`].
- Today's procedures take a snapshot before every change to the box and before every release
  [`docs/ops/PILOT_OPERATIONS.md:71`; `docs/ops/PILOT_RELEASE.md:166-182`]. A release snapshot is kept for at least
  7 days after a successful install, and is deleted only with the owner's go-ahead [`docs/ops/PILOT_RELEASE.md:181-182`].
  **[OWNER DECISION: whether no snapshot is taken while you are signed in without telling you first. No current
  document promises this, and the procedures above take snapshots without telling the salesperson.]**
- Our central records (the cloud) keep about you: your account's name, its platform, your Facebook profile handle,
  its status and the reason for that status [`display_name` and `platform`: `src/cloud/migrations/0001_init.ts:83-84`;
  the profile handle `external_handle`: `src/cloud/migrations/0001_init.ts:86`; `status` and `status_reason`:
  `src/cloud/migrations/0001_init.ts:87-89`; the cloud keeps only the handle, not the full profile address,
  `docs/ops/FACEBOOK_SIGN_IN.md:145-146`], plus audit entries of what was done to your account, such as who
  authorized your sign-in link [`src/cloud/migrations/0001_init.ts:241-250`; `docs/ops/REMOTE_SIGN_IN.md:56-57`].
- The cloud never stores your cookies or your password: they stay in your browser profile on the box
  ["Passwords and cookies stay in the account's browser profile on the box", `docs/ops/REMOTE_SIGN_IN.md:59-60`; the
  tests check that the password appears in no database table, `docs/ops/FACEBOOK_SIGN_IN.md:173-175`].
- Backups of those central records are taken every 6 hours and kept for 7 days, on Dreidas's own server
  [D21, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:30`].

**Your Market Lister key**

- Only you type your key, into the Market Lister extension in the browser on the dealership's Dreidas box. Nobody
  types or pastes it for you, and we never ask you to send it in a message, email, ticket or chat
  [section 2.3 of this page].
- You are not at the box, so what you type reaches its browser through our cloud relay as keystrokes, the same way as
  your password. **Your key therefore passes through our cloud's memory while you type it.** It is never written to a
  database, a log or a file [`docs/ops/FACEBOOK_SIGN_IN.md:168-170`; `docs/ops/REMOTE_SIGN_IN.md:59-60`]. The key
  field shows the key as plain text, so the screen pictures can show it too, also held in memory only
  [`ext:src/panel/view/screens.ts:29-35`].
- **[NOT BUILT, UNVERIFIED: the activation step (sgn-3) that shows you the extension's key page from a distance is not
  built yet. The paragraph above describes how the relay works today and must be checked against sgn-3 once it is
  built and tested.]** (doc-8 drafting note, remove before use: sgn-3 has since been integrated at 2e147bb and is
  SIMULATED only. Check the paragraph against its code and tests before this notice is shown to anyone.)
- When you enter it, the Market Lister service records when the key was last used, as it does for every user
  [`app:0029_bg_per_car.sql:60-67`].

**What the Market Lister extension sends to the Market Lister service**

The extension sends these to the Market Lister service (dreidas-app's own database), not to our cloud
[`ext:src/background/validateKey.ts:47`, `ext:src/background/registry.ts:59`; section 1 of this page]:

- Your key, with almost every request [section 1 of this page].
- When it fills a car: your key, the car's VIN, its price, and car facts: year, make, model, trim, stock number,
  mileage, condition (new or used) and the car's web page address [`p_key`, `p_vin`, `p_price`, `p_car`:
  `ext:src/background/registry.ts:110-111`; the car facts: `ext:src/lib/carFacts.ts:12-21`].
- When it marks a car posted, clears that mark or confirms a sold car's listing is down: your key and the car's VIN
  [`ext:src/background/registry.ts:137`; `ext:src/background/sold.ts:63`].
- When it writes a description: your key and the car's description facts: year, make, model, trim, body style,
  condition, mileage, colors, some specs, the dealership's city, features and the dealer's notes, but never the VIN,
  stock number or price [`ext:src/background/describe.ts:78`; `ext:src/lib/descriptionFacts.ts:5-8`, `:29-51`].
- When it edits a photo: your key, the car's photo and its scene [`ext:src/background/editPhoto.ts:298-301`]. A photo
  already on a clean studio background is not sent [`ext:src/background/editPhoto.ts:2-3`].
- Automatic-posting results ("slot states") are sent only by the extension's pilot build, which is never loaded for
  you [`ext:src/background/auto/rpc.ts:46-51`; section 3 of this page].

**Stopping**

- You can withdraw at any time. Tell the owner, and staff turn your account off at once, so no new job runs for it
  [`docs/ops/PILOT_OPERATIONS.md:251-252`]. On the cloud running today one account cannot be turned off yet. Until the
  next release, staff start no job for your account, or take the whole box offline if it must stop at once
  [`docs/ops/PILOT_OPERATIONS.md:253-257`].
- You can also end the session yourself, without us: log this device out in Facebook's own settings.
  **[UNVERIFIED: that Facebook's settings list this browser as a device you can log out, and that logging it out ends
  the session kept on the box. To verify, after the first approved sign-in, you log the device out in Facebook's
  security and login settings on your phone, and staff then run a session check on the box, which must no longer see
  you signed in (`docs/ops/FACEBOOK_SIGN_IN.md:14-16`). NOT RUN.]**
- Today, turning your account off does **not** delete your browser profile. It stays on the box until we delete it, and
  there is no tool for that yet [`docs/ops/PILOT_OPERATIONS.md:258`]. **[OWNER DECISION: the time within which the
  profile and any snapshot taken while you were signed in are deleted after you withdraw.]**
- If a box is restored from a snapshot, sign-ins go back to the moment of that snapshot
  [`docs/ops/PILOT_RELEASE.md:200-202`].
- If Facebook shows a security check, your account is paused and a person handles it with you. Dreidas never answers
  security checks for you [M10, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:59-60`, `:63`].

**I agree** that Dreidas may keep a signed-in browser profile for my Facebook account on the Pilot Dealer Dreidas box, as
described above, for the pilot.

Name: `<Founder B's full name>`  Date: `<date>`  Signature: `<signature>`

---

**Notes for the owner, not part of the notice:**

- The notice deliberately does not say that the pilot posts or replies on Marketplace. Both are blocked (O01, O02).
- If the GHL link is used for Founder B, add a GHL paragraph only after D31 is decided
  (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:40`).
- **UNVERIFIED:** whether Facebook's terms allow a session kept in a profile like this. Owner consent does not prove
  platform authorization (CLAUDE.md, "Safety, accuracy and security"). That is part of the O01/O02 gates, not this
  notice.
