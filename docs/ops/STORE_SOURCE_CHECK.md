# Store source check: Gates S1 and S1b (before any Store-path Publish)

Status: **S1 NOT RUN. S1b NOT RUN.** Two separate gates with separate outcomes (owner corrections, 2026-11-19; the gate
table is `00_COMMAND_CENTER/PILOT_MILESTONES.md`). S1 must PASS, on the G10, for the exact approved vehicle page, before
any pil-3 job is made for it. S1b is a step inside that approved Store publishing job, before the Store-UI operator
(`src/worker/adapters/store_ui_facebook.ts`, owner decision D35) fills or clicks Publish. S1 PASS does not prove S1b.

Results are testmarket only. These gates check the **dealer website**, the source of the listing. They do not test
Facebook and open neither O01 nor O02. Every Facebook selector, path and phrase used later in the run is **UNVERIFIED
against live Facebook** until a supervised live run.

Why these gates exist: Store 1.3.0 only puts its "Send to Market Lister" button on a dealer vehicle page that its own
detection recognises (`00_COMMAND_CENTER/evidence/store-source-audit/AUDIT.md`, section A steps 3 and 4). If the dealer
site serves the G10's browser an "Access Denied" page or a bot check instead of the vehicle page, there is no button,
and no queue, fill or listing can come from it. S1 checks that the page is accessible (not extension compatibility).
S1b checks the button, inside the publishing job.

## Gate S1: the page loads as a vehicle page from the G10

What it is: a read-only vehicle-page **accessibility** check, not an extension compatibility check. One load of the
job's exact `source_url` in a throwaway headed Chromium on the G10, with the worker stopped, no Store key, no extension,
no Facebook and no click. It records the HTTP status, the title, block markers and a screenshot. PASS: the vehicle page
renders with its vehicle content and no block or challenge. FAIL: blocked, challenged or not a vehicle page, then the
STOP rule below: record `UNSUPPORTED_SOURCE`, no Publish, no workaround; the owner picks an alternative.

Who runs it: session 98 (the supervised G10 window), on the G10, as an ordinary read-only page load.

**For the owner's live test, S1 is the W4 kit's check** (handed to session 98, STAMP 20261119T010726Z). The probe below
(str-1) is **not** run against the G10 in that window. W4 kit verdicts: `PASS`, `BLOCKED`, `UNREACHABLE`,
`INCONCLUSIVE`, `ERROR`, `NOT_RUN`. Only `PASS` passes S1. `BLOCKED`, `UNREACHABLE` or `NOT_RUN` means no pil-3 job and
`UNSUPPORTED_SOURCE`. `INCONCLUSIVE` or `ERROR` is not a PASS either: no pil-3 job, report it to the owner.

How to run it outside that window. Pick one way:

1. With the probe (optional):

   ```sh
   npx tsx scripts/store-source-probe.ts --url "<exact approved vehicle page URL>" --evidence <new empty evidence dir>
   ```

   - The probe opens a **headed** Chromium with a new throwaway profile in the system temp folder. It refuses any
     account profile path and any path under `META_LISTER_DATA_DIR`.
   - It loads no extension. Playwright's default `--disable-extensions` stays on.
   - It makes exactly **one** navigation, then reads markers, takes a screenshot, closes the browser, deletes the
     profile and writes `result.json` plus `screenshot.png`. If the profile folder cannot be deleted, `result.json`
     says `"profileRemoved": false` and the probe prints its path: delete that folder by hand. It is never reused.
   - It never clicks, types, scrolls, reloads or retries, and it does not change the user agent or use a proxy or any
     stealth method.
   - It drops the query string from the recorded URL, and it records no cookies or page text.
   - Output line: `STORE_SOURCE_PROBE verdict=<VERDICT> http=<status> platform=<platform> markers=<...> navigations=<n> final=<address> screenshot=<path>`.
   - Exit codes: `0` ACCESSIBLE_VDP, `3` any other verdict, `1` usage error (for example a non-https URL or an evidence
     dir that is not empty).
   - The verdict already holds the PASS rules below: `ACCESSIBLE_VDP` (and exit `0`) only comes with exactly one page
     load and a final address equal to the approved one. A page that loads another page by itself is `CHALLENGE`. A
     redirect to another address is `NOT_A_VEHICLE_PAGE`.
2. By hand (equivalent): in a **fresh, non-account** Chrome profile on the G10, with no extension, open the URL once,
   take a screenshot, and record the HTTP status from DevTools (Network panel, the document request). On a Dealer.com
   page, also type `DDC.siteSettings.siteId` in the DevTools **Console** and record the value it shows (an empty value,
   `undefined` or an error means there is none). This only reads the page. Do not click on the page, do not reload,
   and do not retry.

| Verdict (probe) | What it means | Gate S1 |
| --- | --- | --- |
| `ACCESSIBLE_VDP` | One page load, ended on the approved address, and a Dealer.com vehicle page (`ws-vehicle-title` widget, a non-empty `DDC.siteSettings.siteId`, a valid VIN in `DDC.dataLayer.vehicles[0]`, and no `ws-inv-listing` results widget) or a DealerInspire car page (config script plus an ld+json `Car` whose VIN ends the URL) | **PASS** |
| `BLOCKED` | HTTP 403, 429 or 503 (the statuses the Store's own regression check reads as a bot check), or an "Access Denied" page (Akamai-style reference number) | **FAIL**: STOP rule |
| `CHALLENGE` | Bot-check page ("Just a moment...", "Verify you are human", a challenge form or CAPTCHA widget), or a page that loaded another page by itself (more than one page load), as a self-reloading check does | **FAIL**: STOP rule |
| `NOT_A_VEHICLE_PAGE` | The page loaded but is not a vehicle page the Store would put a button on at the approved address: a redirect to another address, a results page (on Dealer.com, any page with the `ws-inv-listing` widget: the Store checks it first, `dealercom.ts:123-125`), a Dealer.com page with no vehicle data or no `DDC.siteSettings.siteId` (without it the Store reads no page state and mounts no button: Store `src/lib/pageState.ts:72`, `src/content/dealer/vdp.ts:43-50` at 0d14a5c), a DealerOn vehicle page (Store 1.3.0 has no DealerOn vehicle-page button), or an unrecognised platform | **FAIL**: check the URL is the approved vehicle page. A corrected URL is a new job payload, so it needs the owner's approval before S1 runs on it. Otherwise, alternatives below |
| `ERROR` | Network error, timeout (30 s), another 4xx or 5xx, or the page could not be read | **FAIL**: record it and **do not load the page again** in this window. The probe cannot tell the G10's own network from a site edge that drops or slows the request on purpose, so an ERROR is handled like a refusal for this window. Report it to the owner. Do not record `UNSUPPORTED_SOURCE` unless the owner decides so |

**PASS criteria (all required):**

- the verdict is `ACCESSIBLE_VDP` (or, by hand, the screenshot shows the vehicle page itself with HTTP 200 and, on a
  Dealer.com page, the DevTools console shows a non-empty value for `DDC.siteSettings.siteId`);
- the final address is the approved address itself (`final=` equals it; by hand, the address bar after the load);
- exactly one page load was made (`navigations=1`; by hand, the page did not change by itself).

With the probe, the first item implies the other two. By hand, each is checked.

**FAIL:** anything else.

Record in the session 98 evidence:

- the output line, `result.json` and `screenshot.png` (by hand: the screenshot, the HTTP status and, on a Dealer.com
  page, the `DDC.siteSettings.siteId` value);
- the date and time;
- "G10, read-only, one load".

Probe limits:

- It recognises Dealer.com, DealerInspire and DealerOn by the same markers the Store uses. It does **not** recognise
  Dealer Alchemist or DealereProcess, which give `NOT_A_VEHICLE_PAGE`.
- `ACCESSIBLE_VDP` means the page is right. It does **not** prove the Store's button appears. That needs the licence,
  the site grant and the Store's own script, which is Gate S1b. The same holds for the W4 kit's `PASS`.

## Gate S1b: Send to Market Lister inside the authorized publishing job

What it is: the Send to Market Lister button check **inside** the authorized Store publishing job, the same
pil-3-approved CREATE_LISTING as gate S3. It is that job's `sendFromVdp` step
(`src/worker/adapters/store_ui_facebook.ts:458`, called at `:631`). It runs only after S1 PASS.

Order in the job:

1. precheck: read-back of the seller's list (a Facebook read only);
2. licence (`requireLicensed`) and `ensureSiteGrant`;
3. the posted-rows check (`STORE_ROW_ALREADY_POSTED`);
4. **S1b**: `sendFromVdp` opens the approved vehicle page, needs exactly one `button.dreidas-vdp-btn` and clicks Send;
5. `requirePickerOff`;
6. Fill;
7. the form check;
8. Publish.

**PASS:** the job goes past Send.

**FAIL:** one of these codes from `sendFromVdp`:

- `STORE_VDP_NAVIGATION_FAILED`: the vehicle page did not load;
- `STORE_SEND_BUTTON_MISSING`: no button showed (also when a key notice or platform-mismatch notice shows in its place);
- `STORE_SEND_BUTTON_AMBIGUOUS`: more than one button;
- `STORE_SEND_FAILED`: the button did not reach its success state.

What a FAIL means for the job:

- It comes after the executor's durable MAYBE_SENT (`src/worker/executor.ts:256`). So the job ends **UNKNOWN**, reason
  `NO_CONFIRMATION_AFTER_SEND`, with the code in `action_error` (`executor.ts:277`). It is not FAILED_NOT_SENT.
- The cloud never requeues an UNKNOWN job (`src/cloud/services/jobs.ts:725`, `completeUnknown` at `:760`). It is
  settled by a read. No blind retry.
- Nothing was filled or published. Facebook was only read (the precheck).
- The pil-3 approval is single-use (`consumePilotApproval`, `src/cloud/services/pilot-gate.ts:124`). A rerun needs a
  fresh owner approval.

Record the code, the job's outcome and the read that settled it.

Why S1b has no separate read-only route: the remote sign-in viewer refuses every top-level page outside the Facebook
origins and the activation page (`src/worker/enrollment.ts`, `signInPageAllowed` at `:124`, guards at `:330-401`), so it
cannot show the dealer page in the pilot profile. No read-only Send-button mode exists without new code.

Before the job (onboarding, by hand), so the job's licence and grant steps find everything in place:

1. The **owner** types the Store key into the Store side panel. The operator and the agent never read, type or log the
   key (D35).
2. The **owner** grants the dealer site by hand, during onboarding: in the Store side panel, click the Enable button
   for the dealer origin, then accept Chrome's own permission dialog. Check that the dialog names only the dealer
   site. Do **not** run the operator for this step. Its only grant code, `ensureSiteGrant`, runs inside
   `createListing` (`src/worker/adapters/store_ui_facebook.ts:627`), which goes straight on to Send to Market Lister
   (op:631), Fill and Publish (op:672-687) in the same call. There is no grant-only mode. Without the grant the Store
   never adds its dealer script (Store `src/background/sites.ts:120-131`), so the button cannot appear.
   The later approved run then finds this grant already in place: `ensureSiteGrant` accepts the site's own grant
   (op:443-444) and still requires the Store's script `dealer:<origin>` (op:451). Since #446 the site's own grant is
   the site plus the photo host the Store asks for beside it, by the platform the licence gives the site
   (`STORE_PLATFORM_PHOTO_HOSTS`: DealerInspire, Dealer Alchemist and DealereProcess each add one; Dealer.com none).
   Any other optional grant makes that run stop with `STORE_UNEXPECTED_HOST_GRANTS`.

The job also stops before S1b, after MAYBE_SENT and so also UNKNOWN as above, with nothing filled, when:

- the side panel shows the key screen, not the licensed footer (`.license-footer`): `STORE_LICENSE_NOT_ACTIVE`;
- the origin is not offered for Enable (`STORE_SITE_NOT_LISTED`: the origin is not on the key's server site list);
- an optional grant other than the site and its platform's photo host is in place (`STORE_UNEXPECTED_HOST_GRANTS`;
  before #446 this also stopped every non-Dealer.com site, see AUDIT.md section C item 1).

## STOP rule (S1 FAIL)

If S1 returns `BLOCKED` or `CHALLENGE` (or the manual load shows an "Access Denied" page, a bot-check page, HTTP 403,
429 or 503, or a page that changed into another page by itself):

1. **Stop listing from that source.** Make no pil-3 job for it, so S1b never runs. Do not Send, Fill or Publish for any
   job from that dealer origin.
2. Record the outcome as **`UNSUPPORTED_SOURCE`**, together with:
   - the dealer origin;
   - the verdict and HTTP status;
   - the screenshot;
   - the time.
3. **Never retry around a block.** That rules out:
   - reloads or repeated loads;
   - another browser, profile, user agent, IP, VPN or proxy;
   - stealth or fingerprint changes;
   - solving or waiting out a challenge;
   - slowing down or "humanising" input.

   These are out of scope (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, "Technical methods that are out of
   scope"). A block from the dealer's site is the site owner's answer for that browser.
4. Report it to the owner and pick one of the alternatives below. Do not decide one alone.

## Alternatives when the source is unsupported

- **(a) Ask the website vendor.** The dealership asks its website vendor (for example Dealer.com) to allow the
  dealership's own G10 to load its vehicle pages. This is the dealership's request, made through its normal vendor
  contact. Re-run S1 only after the vendor confirms the change.
- **(b) Another page type on the same site.** Use a page type that Store 1.3.0 supports on the same site. One example
  is a results page that the Store handles in its panel flow. This needs operator work first: the operator today drives
  only the vehicle-page button. It must also pass S1 and S1b in its own form.
- **(c) A dealership-approved feed.** Use a feed the dealership approves (for example an inventory export) with the D34
  bridge listing path in place of the Store UI. That reverses D35 for this dealer, so it is an **owner decision**. It
  keeps every D34 protection (the cloud job ledger, the worker attempt ledger, the pil-3 gate, and owner approval of
  each live operation).

## What this document does not do

It does not:

- change the operator;
- add a live run;
- authorise any Facebook action.

The Publish permission stays exactly as D35 states it: one owner-approved job, through the pil-3 gate, after S1 PASS,
and only once S1b has passed inside that same job. Source facts behind every statement here are in
`00_COMMAND_CENTER/evidence/store-source-audit/AUDIT.md`. The probe's tests are `test/store-source.probe.test.ts`
(local fixtures only, SIMULATED).
