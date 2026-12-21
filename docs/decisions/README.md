# Owner decisions

One file per decision, `DNN-slug.md` (`D53b`, `D24b` for the two renamed duplicates). Each file gives the ID, the date,
the current status, the decision text and its source commit or file.

- **D01 to D70** were copied word for word from `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md` at d9af15c
  (2026-12-05). That table is now historical; this folder is the record.
- **D71 to D84** (and later numbers) were not in that table. They are dated owner decisions found in the owner's Claude session notes
  and the build log, each marked "recorded from session notes, <date>".
- **D50** exists only on draft PR #245 and is listed here as proposed, not adopted. **D24b** exists only on the
  unmerged branch `task/lead-manager-studio`.
- P and O rows (engineering proposals, open items, external gates), the out-of-scope technical methods and the
  resolved historical contradictions are in [standing-rules.md](standing-rules.md).

**Status words.** *Current*: in force. *Superseded by Dxx*: replaced. *Narrowed by Dxx*: a later decision limits or
changes part of it. *Amended by Dxx*: a later decision widens or rewrites part of it. A later owner decision wins where
two conflict; each file says which.

## Numbering rule

1. Fetch first: `git fetch origin`, then look at `docs/decisions/` on `origin/main` and at the open pull requests.
2. Take the next free number after the highest one there. Never reuse a number, even for a superseded decision.
3. Add one file `DNN-slug.md` in the same format, and one row to the index below, in the pull request that records
   the decision. Quote the owner's words verbatim and give the date and where they were said.
4. CI's `check-repo` (`node scripts/dev/check-repo.mjs`, added by the consolidation) fails on a duplicate ID. If another pull request took your
   number first, take the next free one before merging.

**Duplicates resolved on 2026-12-05 (no history lost):**
- **D53** was used twice on 2026-12-01. "Replies to buyers start in review" (ff3f65f) came first and keeps D53. "Inventory
  production sprint" (8ef7606, about an hour later) is now **D53b**.
- **D24** was used on two branches. The main record's D24 (website-first inventory, e64c741, 2026-11-11) keeps its ID
  because it has been cited everywhere since. The AI Lead Manager model row on `task/lead-manager-studio` (6f3ab6c,
  2026-11-09, an earlier date but never in the main record) is **D24b**.
- **D24 and D25 on `task/ai-training-mvp`** (aa04d4e, 2026-11-12) were already renumbered to D28 and D29 when they were
  merged (PR #60); their files say so.

## Index

| ID | Date | Decision | Status |
|---|---|---|---|
| [D01](D01-organic-personal-facebook-marketplace-vehicle-listing-personal-inbox.md) | 2026-11-06 | Organic PERSONAL Facebook Marketplace vehicle listing + personal inbox as target | Current |
| [D02](D02-fully-unattended-routine-listing-creation-updates-retirement-inquiries.md) | 2026-11-06 | Fully unattended routine listing creation/updates/retirement/inquiries | Current |
| [D03](D03-physical-preloaded-mini-pc-located-at-each-dealership.md) | 2026-11-06 | Physical preloaded mini PC located at EACH dealership | Current |
| [D04](D04-one-dedicated-linux-execution-vm-per-dealership.md) | 2026-11-06 | ONE dedicated Linux execution VM per dealership | Current |
| [D05](D05-central-cloud-control-plane-for-all-dealers-and.md) | 2026-11-06 | Central cloud control plane for all dealers and boxes | Current |
| [D06](D06-salesperson-signs-in-through-dreidas-dashboard-to-assigned.md) | 2026-11-06 | Salesperson signs in through Dreidas dashboard to assigned persistent browser | Current |
| [D07](D07-72-hours-from-delivery-of-first-mini-pc.md) | 2026-11-06 | 72 hours from delivery of first mini PC for tangible trustworthy lean product | Current |
| [D08](D08-first-build-is-permanent-first-version-expand-incrementally.md) | 2026-11-06 | First build is permanent first version | Current |
| [D09](D09-chrome-extension-runtime-is-never-the-new-execution.md) | 2026-11-06 | Chrome extension runtime is NEVER the new execution foundation | Narrowed by D34 and D35 |
| [D10](D10-exclude-meta-seller-application-entirely.md) | 2026-11-06 | Exclude Meta Seller application entirely | Current |
| [D11](D11-progressive-workload-onboarding-for-every-account-no-invented.md) | 2026-11-06 | Progressive workload onboarding for every account | Current |
| [D12](D12-operator-controlled-ghl-conversational-booking-without-calendar-links.md) | 2026-11-06 | Operator-controlled GHL, conversational booking without calendar links | Current |
| [D13](D13-pay-per-qualified-lead-as-business-direction.md) | 2026-11-06 | Pay per qualified lead as business direction | Current |
| [D14](D14-pilot-one-dealership-then-more-2-4-accounts.md) | 2026-11-06 | Pilot one dealership, then more; 2–4 accounts early, 7–9 longer term | Current |
| [D15](D15-one-small-physical-black-box-shipped-preconfigured-plug.md) | 2026-11-06 | One small physical black box shipped preconfigured | Current |
| [D16](D16-avoid-writing-oversized-architecture-docs-instead-of-working.md) | 2026-11-06 | Avoid writing oversized architecture docs instead of working code | Current |
| [D17](D17-first-mini-pc-ordered-2026-11-06-gmktec.md) | 2026-11-06 | First mini PC ordered (2026-11-06) | Current |
| [D18](D18-code-lives-in-the-dreidas-github-org-private.md) | 2026-11-06 | Code lives in the DREIDAS GitHub org | Current |
| [D19](D19-the-product-is-named-meta-lister-platform-dreidas.md) | 2026-11-06 | The product is named Meta Lister Platform | Current |
| [D20](D20-the-cloud-for-the-72-hour-test-runs.md) | 2026-11-07 | The cloud for the 72-hour test runs on cloudhost in Docker (Option 1b) | Current |
| [D21](D21-pilot-backups-stay-on-cloudhost-meta-lister-pilot.md) | 2026-11-07 | Pilot backups stay on cloudhost (`~/meta-lister-pilot/backups`, every 6 hours, kept 7 days) | Current |
| [D22](D22-pilot-admin-logins-ops-dreidas-example-platform-admin.md) | 2026-11-07 | Pilot admin logins: ops@dreidas.example and ops+dealer@dreidas.example | Current |
| [D23](D23-no-disk-encryption-on-the-pilot-box.md) | 2026-11-07 | No disk encryption on the pilot box | Current |
| [D24](D24-dealership-inventory-comes-first-from-the-dealership-s.md) | 2026-11-11 | Dealership inventory comes first from the dealership's own public website (website-first extraction) | Current |
| [D24b](D24b-the-ai-lead-manager-uses-openai-gpt-4o.md) | 2026-11-09 | The AI Lead Manager uses OpenAI `gpt-4o-mini` | Archived (unmerged branch only) |
| [D25](D25-this-program-builds-inventory-extraction-sync-listing-planning.md) | 2026-11-11 | This program builds inventory extraction, sync, listing planning, dashboard, onboarding ops and a TestMarket end-to-end proof | Narrowed by D31 |
| [D26](D26-engineering-runs-under-a-supervised-multi-agent-harness.md) | 2026-11-11 | Engineering runs under a supervised multi-agent harness on the dev PC | Narrowed by D81 |
| [D27](D27-the-separate-browser-pipeline-cycles-1-3-worktree.md) | 2026-11-11 | The separate browser pipeline (Cycles 1–3) owns browser execution; this program builds cloud-side | Current |
| [D28](D28-trainer-d-s-ai-training-dashboard-answers-with-openai.md) | 2026-11-12 | Trainer D's AI Training Dashboard answers with OpenAI `gpt-6.1-terra` | Current |
| [D29](D29-trainer-d-s-corrections-are-one-shared-pool-across.md) | 2026-11-12 | Trainer D's corrections are one shared pool across categories | Current |
| [D30](D30-staging-program-is-the-development-baseline-every-new.md) | 2026-11-12 | `staging/program` is the development baseline | Superseded by D83 (cut of 2026-12-05) |
| [D31](D31-build-the-reusable-multi-dealership-ghl-integration-now.md) | 2026-11-12 | Build the reusable multi-dealership GHL integration now (backend, verified booking, minimal dashboard), through the supervised harness | Narrowed by D66 |
| [D32](D32-the-existing-ghl-private-integration-token-for-the.md) | 2026-11-13 | The existing GHL Private Integration Token for the pilot location and its current permissions are approved as they are | Current |
| [D33](D33-synthetic-test-only-crm-writes-to-the-pilot.md) | 2026-11-13 | Synthetic test-only CRM writes to the pilot GHL location are authorized under preconditions | Narrowed by D66 |
| [D34](D34-restricted-worker-controlled-extension-bridge-for-the-facebook.md) | 2026-11-16 | Restricted, worker-controlled extension bridge for the Facebook pilot | Current |
| [D35](D35-the-g10-operator-drives-the-original-store-extension.md) | 2026-11-17 | The G10 operator drives the original Store extension through its own UI | Current |
| [D36](D36-an-empty-seller-s-list-counts-as-no.md) | 2026-11-18 | An empty seller's list counts as "no listings" for the Store-UI duplicate precheck | Current |
| [D37](D37-inbox-reads-and-replies-go-through-our-own.md) | 2026-11-18 | Inbox reads and replies go through our own worker-controlled, signed-in browser session | Narrowed by D70 |
| [D38](D38-ai-ownership-split-trainer-d-owns-the-sales-behaviour.md) | 2026-11-18 | AI ownership split: Trainer D owns the sales behaviour, engineering owns the runtime | Current |
| [D39](D39-private-connectivity-and-remote-maintenance-over-tailscale-amended.md) | 2026-11-18 | Private connectivity and remote maintenance over Tailscale (amended by D45) | Amended by D45 |
| [D40](D40-2-3-approved-facebook-accounts-and-a-separate.md) | 2026-11-18 | 2–3 approved Facebook accounts and a separate unattended pilot policy | Amended by D42 |
| [D41](D41-sold-vehicles-a-tested-retirement-path-or-a.md) | 2026-11-18 | Sold vehicles: a tested retirement path, or a documented containment procedure | Current |
| [D42](D42-ship-decisions-of-2026-11-20-lean-ship.md) | 2026-11-20 | Ship decisions of 2026-11-20: lean ship, autoposting on 4 accounts, network Both | Amended by D47 |
| [D43](D43-superseded-in-its-numbers-by-d48-2026-11.md) | 2026-11-20 | Pilot warm-up: phase one only, 2 listings per account per day, for the first 3 days | Superseded by D48 |
| [D44](D44-live-browser-view-admins-platform-admin-tenant-admin.md) | 2026-11-21 | Live browser view | Amended by D68 |
| [D45](D45-public-dashboard-amends-d39-the-staff-dashboard-admin.md) | 2026-11-21 | Public dashboard (amends D39) | Amended by D99 (idle limit 4 hours) |
| [D46](D46-cities-per-account-admins-set-a-list-of.md) | 2026-11-21 | Cities per account | Current |
| [D47](D47-dealership-setup-and-warm-up-from-the-dashboard.md) | 2026-11-22 | Dealership setup and warm-up from the dashboard | Current |
| [D48](D48-warm-up-follows-the-owner-s-best-practices.md) | 2026-11-23 | Warm-up follows the owner's Best Practices sheet | Amended by D49 |
| [D49](D49-phase-1-of-the-warm-up-the-g10.md) | 2026-11-23 | Phase 1 of the warm-up: the G10 operator saves 2 listings a day and joins groups | Narrowed by D90 |
| [D50](D50-inventory-is-collected-on-the-dealership-box.md) | 2026-11-29 | Inventory is collected on the dealership box | Proposed, not adopted (draft PR #245) |
| [D51](D51-standing-remote-sign-in-invite-no-first-browser.md) | 2026-11-30 | Standing remote sign-in invite: no first-browser claim | Current |
| [D52](D52-one-assistant-for-every-dealership-a-dealership-differs.md) | 2026-12-01 | One assistant for every dealership; dealerships differ only by a few fields | Current |
| [D53](D53-replies-to-buyers-start-in-review-the-assistant.md) | 2026-12-01 | Replies to buyers start in review: a person sends, edits or skips each draft | Narrowed by D64 |
| [D53b](D53b-inventory-production-sprint-website-inventory-is-read-through.md) | 2026-12-01 | Inventory production sprint: website inventory is read through the dealership box | Current |
| [D54](D54-the-assistant-writes-like-the-gm-s-the-gm.md) | 2026-12-01 | The assistant writes like the GM's (the GM's) conversations, keeps two urgency lines, uses more examples and never counters an offer | Current |
| [D55](D55-model-gpt-6-luna-ok-for-the-b792864.md) | 2026-12-01 | Model gpt-6-luna; OK for the b792864 upgrade and the first live inbox read and reply | Current |
| [D56](D56-salesperson-sold-page-a-rep-marks-a-car.md) | 2026-12-02 | Salesperson Sold page | Current |
| [D57](D57-in-transit-vehicles-are-held-until-they-arrive.md) | 2026-12-02 | In-transit vehicles are held until they arrive | Current |
| [D58](D58-a-new-listing-that-was-never-sent-is.md) | 2026-12-03 | A new listing that was never sent is not a post | Current |
| [D59](D59-the-box-does-not-stop-at-the-extension.md) | 2026-12-03 | The box does not stop at the extension's "Check before you publish" colleague warning | Current |
| [D60](D60-the-box-operator-gets-an-ai-fallback-when.md) | 2026-12-03 | The box operator gets an AI fallback | Current |
| [D61](D61-messaging-runs-at-any-hour-the-posting-windows.md) | 2026-12-03 | Messaging runs at any hour; the posting windows are for new listings only | Current |
| [D62](D62-a-post-counts-as-ours-when-the-box.md) | 2026-12-03 | A post counts as ours when the box clicked Publish and exactly one matching listing then shows | Current |
| [D63](D63-when-the-price-on-the-dealer-s-vehicle.md) | 2026-12-03 | When the price on the dealer's vehicle page differs from our inventory price, the dealer page wins | Current |
| [D64](D64-for-now-the-pilot-dealer-pilot-account-s.md) | 2026-12-03 | For now the Pilot Dealer pilot account's inbox is read every 30 seconds and its replies go out automatically | Superseded in part by D69 |
| [D65](D65-the-assistant-s-aim-is-a-visit-at.md) | 2026-12-04 | The assistant's aim is a visit at a set time, not a phone number | Amended by D93 (two times in every reply) |
| [D66](D66-connect-the-calendar-for-the-pilot-dealer-pilot.md) | 2026-12-04 | Connect the calendar for the Pilot Dealer pilot; real Marketplace buyers may go into GHL | Current |
| [D67](D67-a-listing-does-not-show-the-same-shot.md) | 2026-12-04 | A listing does not show the same shot twice | Current |
| [D68](D68-the-full-live-view-shows-the-whole-browser.md) | 2026-12-04 | The full live view shows the whole browser window, and take control works on all of it (amends D44) | Current |
| [D69](D69-fast-replies-come-from-watching-the-open-page.md) | 2026-12-04 | Fast replies come from watching the open page, not from a fast timer | Current |
| [D70](D70-the-inbox-is-read-and-answered-through-facebook.md) | 2026-12-04 | The inbox is read and answered through Facebook's Messenger pop-up, not the Marketplace inbox page | Narrowed by D87 |
| [D71](D71-relayed-ai-director-directives-are-cross-checked-before.md) | 2026-11-18 | Relayed AI-director directives are cross-checked before anyone acts on them | Current |
| [D72](D72-if-it-works-it-works-the-merge-check.md) | 2026-11-20 | "If it works it works": the merge check is typecheck only; the full suite runs in CI and on the release | Narrowed by D83 |
| [D73](D73-no-minimum-time-gap-between-posts-one-account.md) | 2026-11-20 | No minimum time gap between posts; one account never runs two jobs at once | Superseded by D48 for spacing |
| [D74](D74-salesperson-names-and-consent-text-are-handled-by.md) | 2026-11-21 | Salesperson names and consent text are handled by the owner | Current |
| [D75](D75-everything-an-operator-does-can-be-done-on.md) | 2026-12-01 | Everything an operator does can be done on the dashboard, intuitive and professional | Current |
| [D76](D76-founder-b-is-a-dreidas-admin.md) | 2026-12-02 | Founder B is a Dreidas admin | Current |
| [D77](D77-dashboard-redesign-in-place-option-a-with-fixed.md) | 2026-12-02 | Dashboard redesign in place (option A) with fixed usability rules | Current |
| [D78](D78-new-vehicles-whose-website-shows-no-mileage-are.md) | 2026-12-02 | New vehicles whose website shows no mileage are listed at 0 miles | Current |
| [D79](D79-the-listed-price-includes-the-documentary-fee.md) | 2026-12-03 | The listed price includes the documentary fee | Current |
| [D80](D80-the-brand-on-screen-stays-meta-lister.md) | 2026-12-03 | The brand on screen stays "Meta Lister" | Current |
| [D81](D81-the-task-runner-is-kept-for-well-specified.md) | 2026-12-03 | The task runner is kept, for well-specified work only | Narrowed by D83 |
| [D82](D82-the-facebook-hard-limit-lines-leave-the-new.md) | 2026-12-04 | The Facebook "hard limit" lines leave the new CLAUDE.md | Current |
| [D83](D83-consolidation-main-is-fast-forwarded-with-history-kept.md) | 2026-12-04 | Consolidation: main is fast-forwarded with history kept, and GitHub is the shared record | Current |
| [D84](D84-founder-access-no-mandatory-2fa-both-founders-keep.md) | 2026-12-04 | Founder access: no mandatory 2FA; both founders keep full admin and bypass | Current |
| [D85](D85-the-task-runner-integrates-through-pull-requests-into-main.md) | 2026-12-05 | The task runner integrates through pull requests into a protected main | Proposed (in effect when PR #338 merges) |
| [D86](D86-founder-b-may-deploy-and-roll-back-on-his-own.md) | 2026-12-05 | Founder B may deploy and roll back on his own (answers #306) | Amended by D91 (releases) |
| [D87](D87-the-inbox-tab-keeps-the-marketplace-inbox-page-open.md) | 2026-12-05 | Each salesperson's browser gets its own inbox tab, which keeps the Marketplace inbox page open (#340) | Current |
| [D88](D88-an-unknown-never-stops-an-account-only-the-item-waits.md) | 2026-12-06 | An UNKNOWN never stops an account; only the item waits, and a run of them starts a check, then an admin card (#369, #370) | Amended by D94 |
| [D89](D89-a-reply-that-was-not-sent-is-sent-again-capped.md) | 2026-12-07 | A reply to a buyer that was not sent is sent again automatically, with the same text, a few times at most (#374) | Current |
| [D90](D90-start-warm-up-skips-the-phase-1-group-joins.md) | 2026-12-08 | Start warm-up skips the Phase 1 group joins by default, until the join reader matches live group pages (#376, #396) | Current |
| [D91](D91-claude-builds-checks-and-installs-worker-releases.md) | 2026-12-07 | Claude builds, checks and installs worker releases; a founder only says yes to each deploy (#355) | Current |
| [D92](D92-pilot-dealer-posts-used-cars-only-cheapest-first.md) | 2026-12-09 | Pilot Dealer posts used cars only, the cheapest first; both are posting rules on the dashboard (#374) | Current |
| [D93](D93-the-assistant-offers-two-times-once-not-in-every-reply.md) | 2026-12-09 | The assistant offers two visit times once, not in every reply (#388) | Amended by D95 (not sure yet) |
| [D94](D94-every-unknown-gets-a-yes-or-a-no.md) | 2026-12-09 | Every unknown gets a yes or a no, and Meta Lister finds it out by itself (#374) | Current |
| [D95](D95-a-buyer-who-is-not-sure-yet-gets-no-times.md) | 2026-12-10 | A buyer who is not sure yet gets no times, only "No worries. It is still available right now." (#425) | Current |
| [D96](D96-start-warm-up-knows-the-store-is-ready.md) | 2026-12-10 | Start warm-up waits until staff tick that the Store key is entered and "Choose photos before filling" is off; later the box reads the Store panel itself (#424) | Current |
| [D97](D97-dependabot-alerts-on-now-secret-protection-waits-for-its-price.md) | 2026-12-10 | Dependabot alerts go on now (free); secret scanning and push protection wait for their price (#309) | Current |
| [D98](D98-replies-book-and-send.md) | 2026-12-12 | Replies in REVIEW offer real calendar times; "Book and send" books the visit only after a person approves it, and the reply goes only after the booking is checked; off by default, per account; ask only for the name or cell number still missing (#482) | Current |
| [D99](D99-public-dashboard-idle-limit-is-4-hours.md) | 2026-12-13 | The public dashboard signs a staff user out after 4 hours without a click, not 30 minutes (#497) | Current |
| [D101](D101-a-question-never-agrees-to-a-visit-time.md) | 2026-12-15 | A question never agrees to a visit time, with or without its question mark; a clear pick beside a question only about what happens at the visit holds the time (#554) | Current |

## Open owner decisions

Built from `00_COMMAND_CENTER/OPEN_DECISIONS.md` (last updated 2026-11-18) and the 2026-12-04 audit, keeping only
items still open on 2026-12-05. One GitHub issue each, label `type:owner-decision`. Close the issue when the decision is
recorded here under the next free number.

| Issue | Decision needed | From |
|---|---|---|
| [#295](https://github.com/DREIDAS/meta-lister-platform/issues/295) | Physical security plan for the unencrypted boxes (D23, gate S9) | OPEN_DECISIONS, field pilot |
| [#296](https://github.com/DREIDAS/meta-lister-platform/issues/296) | Salesperson consent records before enrollment (O06, gate P1; the owner writes the text, D74) | OPEN_DECISIONS, decision 16 |
| [#297](https://github.com/DREIDAS/meta-lister-platform/issues/297) | Who at Pilot Dealer authorized reading the dealership website (D24) | OPEN_DECISIONS, field pilot |
| [#298](https://github.com/DREIDAS/meta-lister-platform/issues/298) | A real salesperson calendar in GHL for Pilot Dealer (D66 uses the test calendar until then) | OPEN_DECISIONS, GHL |
| [#299](https://github.com/DREIDAS/meta-lister-platform/issues/299) | Accept or fix the browser resend duplicate (decision 15, R5) | OPEN_DECISIONS |
| [#300](https://github.com/DREIDAS/meta-lister-platform/issues/300) | DHCP reservation for cloudhost on the home router | OPEN_DECISIONS |
| [#301](https://github.com/DREIDAS/meta-lister-platform/issues/301) | Box capacity for 7 to 9 accounts (decision 13) | OPEN_DECISIONS |
| [#302](https://github.com/DREIDAS/meta-lister-platform/issues/302) | Billable lead definition, dedupe, pricing and disputes (O04) | OPEN_DECISIONS |
| [#303](https://github.com/DREIDAS/meta-lister-platform/issues/303) | Approve the D50 distributed inventory spec, revision 3 (PR #245) | D50 review 2026-11-30 |
| [#304](https://github.com/DREIDAS/meta-lister-platform/issues/304) | Second Toyota Dealer website access | BUILD_LOG 2026-12-03 |
| [#305](https://github.com/DREIDAS/meta-lister-platform/issues/305) | Does a merge into main need the other founder's approval? | Audit 2026-12-04, K3 |
| [#306](https://github.com/DREIDAS/meta-lister-platform/issues/306) | Who may deploy and roll back, and from where | Audit 2026-12-04, K5 |

Also waiting on the owner, tracked as follow-ups: off-host backups and their cost ([#307](https://github.com/DREIDAS/meta-lister-platform/issues/307)), the cloudhost disk
filling around 2026-12-08 ([#314](https://github.com/DREIDAS/meta-lister-platform/issues/314)), and closing Tailscale SSH from the dealership VM to cloudhost
([#308](https://github.com/DREIDAS/meta-lister-platform/issues/308)).

**Not carried over** (resolved or moot by 2026-12-05):
- Production model choice after ai-3: D55 (gpt-6-luna, 2026-12-01).
- USB Ethernet adapter: the built-in port works on the HWE kernel (net-4, 2026-11-29); the Pilot Dealer box runs on Ethernet.
- Cycle 1 on the G10: Release Gate 1 passed on 2026-11-13.
- Decision 11 (demo vehicle and photos): overtaken by live posting from the dealership's own inventory.
- Decisions 1 to 4 and 18 (Marketplace gate questions): live work runs on the owner's call (D47, D49); O01 and O02 stay
  EXTERNALLY_DEPENDENT as labels, not as an owner question.
- Decision 17 (GitHub plan): the org is on GitHub Team (audit 2026-12-04).
- Decision 12 (only if the power-cut test fails): conditional; the test itself is issue #1.
- Which inventory source for the pilot (O03): the Pilot Dealer website, hourly through the box (D24, D53b).
- GHL production activation: D66 allows real buyers at the Pilot Dealer location.
- Fast-forward versus fresh-start main, 2FA, Founder B's admin role and ChatGPT's access: D83 and D84.
