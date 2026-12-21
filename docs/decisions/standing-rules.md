# Standing rules, proposals and external gates

Copied word for word from `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md` (baseline d9af15c) so that nothing in
that file exists only in the historical folder. The owner decisions themselves (D01 to D84) are one file each in this
folder; see [README.md](README.md). P rows are engineering proposals, O rows are open items and external gates. Where a
later owner decision changed an O row, the note after the table says so.

| ID | Item | Status | Notes / precedence |
|---|---|---|---|
| P01 | TypeScript/Node cloud + worker, PostgreSQL central, SQLite local | BUILT | Worker running on the G10, cloud on cloudhost (D20), both in CI. PGlite in dev/test and on the pilot cloud; real Postgres 18.6 only in CI; `node:sqlite` worker journal |
| P02 | Playwright with on-disk persistent profiles | BUILT | One `launchPersistentContext` profile per account. 8 browsers on testmarket pages = 579 MiB in the G10 VM (2026-11-07); real Marketplace pages not measurable yet |
| P03 | Secure restricted remote screen for enrollment | BUILT | Built as a worker-mediated picture-only screencast (JPEG out, checked clicks/keys in), not noVNC; CDP never leaves the worker. Used by the owner on the G10 2026-11-07 (testmarket) |
| P04 | HTTPS/WebSocket outbound channel, minimal worker API | BUILT | Versioned device API over HTTPS with a name-constrained pilot CA; WebSocket only for the sign-in screen |
| P05 | Multi-tenant IDs, durable job format, versioned contracts and migrations | ENGINEERING_REQUIREMENT | Low-cost structural safeguards against major rewrites |
| O01 | Personal organic listing create/edit/retire interface | EXTERNALLY_DEPENDENT | Unproven authorization and sustainable technical method |
| O02 | Personal Marketplace inbox read/reply interface | EXTERNALLY_DEPENDENT | Not equivalent to Page API |
| O03 | Exact approved inventory feed and sync SLA | OWNER_OPEN | First test can use one manually supplied vehicle/CSV |
| O04 | Qualified/billable lead definition, dispute and dedupe | OWNER_OPEN | Later stage |
| O05 | Device CPU/RAM limits, browser density | NEEDS_BENCHMARK | Partly measured on testmarket only (P02); the G10's BIOS reports 32 GB maximum, not tested with larger modules (D17) |
| O06 | Employee consent, data processing, revocation and retention details | OPEN | Secure designs required from start; roadmap decision 16 before any real salesperson signs in |
| O07 | Particular mini PC SKU and purchase date | RESOLVED by D17 | GMKtec G10 ordered and delivered 2026-11-06 |

Later decisions that touch these rows: O03 (inventory source) is narrowed by D24 and D53b (website-first, read through
the dealership box); O06 (consent) by D74 (the owner handles the consent text); O07 is resolved by D17. O01 and O02
stay EXTERNALLY_DEPENDENT: no owner decision marks them passed.

## Technical methods that are out of scope
Stated by Claude on 2026-11-06 and accepted by the owner (who confirmed that no promise of undetectability, security-challenge bypass or
enforcement-evasion method is asked for); copied here from a Claude memory note so it lives
in the repo: no fingerprint spoofing or anti-detect browsers, no stealth patches, no proxy or IP rotation, no CAPTCHA or
security-check solving, no input "humanization" meant to fool detection, no ways around restricted or banned accounts.
In scope without detection worries blocking it: ordinary browser infrastructure, account isolation, legitimate
authentication (the employee completes their own login and MFA), durable automation, cloud orchestration, session
reliability and recovery. M10 is an account-health rule (spot a check or restriction, pause the account, open an
exception, the employee signs in again), not a ban on building the autonomous product.

## Historical contradictions explicitly resolved
- Older documents that say 'cloud only', 'one VM per account', 'tower servers', or 'physical local VM not selected' are superseded by D03–D05.
- Earlier P1A/P1B Qwen papers may claim deliverables complete; current project state is 0/8 fully approved authoritative deliverables, with research drafts and code audit available.
- Earlier proposals to capture raw session cookies, use undocumented GraphQL, mutate images to alter enforcement, or guarantee session persistence are NOT approved.
- Hermes proposals for manual-first publishing or approval of every message were rejected.
- The owner wants extremely lean execution without abandoning enterprise design, especially 72 hours AFTER hardware delivery.
