# GHL Integration Technical Specification — Meta Lister Platform

**DRAFT — AWAITING OWNER REVIEW**

**Build status (2026-11-13):** built in PIT mode with polling (tasks ghl-0 to ghl-5, owner decisions D31–D33); not built: OAuth and webhooks. What is proven SIMULATED, TESTMARKET and LIVE GHL, and the live synthetic run: `docs/ops/GHL_PILOT.md`.

Version 0.2 · 2026-11-11 · written against commit `2085efe` (branch `task/26-ghl-spec`) and the unmerged master spec
(`origin/task/master-technical-spec` at `f6ff0d4`, `00_COMMAND_CENTER/MASTER_TECHNICAL_SPEC.md` §2.7). **Status and
scope:** this is documentation only. No GHL (HighLevel / LeadConnector) code exists in this repo. No GHL agency,
sub-account, Marketplace app, OAuth install or Private Integration token is configured for Dreidas. Nothing here has
been checked against a live GHL account: every GHL fact below comes from a documentation research pass dated
2026-11-11 (Appendix A). Version 0.1's author did not re-fetch those pages, and one claim (OP16: "`contactId` is
required on opportunity create") turned out to be wrong. Version 0.2 re-fetched, on 2026-11-11, every page behind a
claim it changed. Those claims are marked "re-fetched 2026-11-11" in Appendix A. The fetches went through a
summarizing tool that allows only short verbatim quotes. All other claims are still as the research pass recorded
them. Step R0 (§23) re-fetches the rest before owner review. The integration is a later-phase
item under D12 ("Operator-controlled GHL, conversational booking without calendar links") and is not part of the
72-hour slice (`LEAN_72_HOUR_BUILD.md` lists "live GHL" as out of the lean build). It plugs into the lead engine and
booking pipeline of master spec §2.3–§2.7, which are themselves SPECIFIED, not BUILT. Every platform result is
testmarket only until O01/O02 open; a GHL record made for a testmarket lead goes only to a sandbox GHL location
(§19, rule X9). "Live GHL" (a real GHL account) and "live Marketplace" (O01/O02) are separate gates.

**Out of scope:** AI qualification rules (what the lead engine decides or says: master §2.6); human takeover strategy
(when and how staff take over a conversation; this spec only hands the engine a typed error); calendar links (D12:
never generated, never sent to a buyer); GHL Conversations as a buyer channel (buyers talk on Marketplace; we send no
SMS, email or chat through GHL); authoring GHL workflows; creating or changing GHL pipelines, calendars or custom
fields through the API; billing (O04).

### How to read the evidence labels

| Label | Meaning |
|---|---|
| `[AU17·D]` | **Documented.** Claim AU17 in Appendix A, read by the research pass on an official HighLevel page (marketplace.gohighlevel.com, help.gohighlevel.com, or HighLevel's GitHub docs repo). Documented is not verified: no request has been sent to GHL. |
| `[AU18·I]` | **Inferred.** Reasoning from documented text, or a design consequence the research drew. It may be wrong. |
| `[OP09·U]` | **Unverified.** The docs are silent, unreadable or contradict each other. |
| `UNVERIFIED (E07)` | A point the research did not cover at all. `E07` is the sandbox experiment in §22.2 that settles it. |
| `REPO` | Read from this repository at `2085efe` (file path given). |
| Master §n | `MASTER_TECHNICAL_SPEC.md` on the unmerged branch named above. |
| (no label) | A Dreidas design proposal: tables, state machines, keys, TypeScript. Nothing in this spec is BUILT. |

Claim prefixes: **AU** auth, versioning, install, PITs · **CO** contacts · **OP** opportunities and pipelines ·
**CA** calendars and time · **WH** webhooks and rate limits. The URL and status of every claim are in Appendix A. No
claim is labelled "verified": the research pass inspected primary docs, only the claims marked "re-fetched
2026-11-11" were re-inspected for this version, and nothing has been tested. Where the research said "verified on
re-fetch" it means the page was read twice. Its caveats on quotes taken through a summarizing fetch are repeated at
the top of Appendix A.

---

## 1. Integration architecture

### 1.1 Placement
The integration is a module `src/cloud/ghl/` inside the existing cloud process (modular monolith, P05), run as its
own loop like the lead engine (master §2.3). The dealership worker never talks to GHL: it holds no GHL credential,
the box opens no inbound port (master §0.3), and GHL calls are cloud-side external effects with the same discipline
as worker jobs (master §2.7, invariants I2, I4, I5).

```
 lead engine (master §2.3): enqueue GHL ops        booking pipeline (master §2.7): CalendarProvider 'ghl'
 ┌──────────────────────────────────── src/cloud/ghl/ ───────────────────────────────────┐
 │ GhlRunner: 1 s tick, claims ghl_operations FOR UPDATE SKIP LOCKED                       │
 │ ledger PREPARED → SENT → ACKNOWLEDGED → CONFIRMED  (or UNKNOWN / REJECTED / DIVERGED)   │
 │ ContactGateway · OpportunityGateway · GhlCalendarProvider · Reconciler (reads only)     │
 │ GhlClient (endpoint table, Version header, outcome classes) · RateLimiter (buckets)     │
 │ CredentialStore (encrypted tokens, single-flight refresh, PIT rotation) · Drift checker │
 │ Webhook receiver POST /v1/ghl/webhooks (optional, needs a public host)                  │
 └──────────────┬──────────────────────────────────────────────────────▲──────────────────┘
                │ HTTPS out, to https://services.leadconnectorhq.com    │ HTTPS in (GD9)
                ▼ [AU01·D]                                              │ GHL webhook delivery
```

### 1.2 One lead, end to end
1. Inbox ingest creates a lead (REPO `src/cloud/services/inbox.ts`), and the lead engine moves its conversation
   (master §2.5).
2. At the trigger chosen in GD5, the engine enqueues `CONTACT_CREATE` (§5) and then `OPPORTUNITY_CREATE` (§7).
3. In `SCHEDULING`, the engine calls `CalendarProvider.availability` (§9), which reads GHL free slots.
4. On `BOOK`, master §2.7 inserts the `appointments` row (`BOOKING`); the GHL provider runs `APPOINTMENT_CREATE`
   (§11) and verifies it by reading it back (§12).
5. Only a verified booking becomes `BOOKED`; the engine then sends the confirmation through the worker's ordinary
   `SEND_REPLY` (date, time, address, no calendar link: D12), and the GHL runner moves the opportunity stage (§7).

### 1.3 Design rules
| ID | Rule |
|---|---|
| G1 | Every GHL write is a `ghl_operations` row committed **before** the HTTP request. No HTTP call ever runs inside a database transaction: on PGlite, `tx()` holds the single connection for the whole transaction (REPO `src/cloud/db/db.ts`), so a slow GHL call would stall the whole cloud. |
| G2 | A write whose outcome may have happened is `UNKNOWN` and is never sent again. Only a read resolves it (mirrors I5). |
| G3 | GHL is the record for the dealership's CRM; Dreidas is the record for leads, listings and conversations. We create and annotate. We never delete contacts, opportunities or appointments, never change pipelines, calendars, custom-field definitions or DND settings. |
| G4 | Webhooks are hints, an API read is the truth. Nothing depends on a webhook arriving. |
| G5 | One GHL location maps to exactly one dealership, and every call asserts it (§19). |
| G6 | Testmarket leads go only to sandbox locations; production locations take only live leads (§19 X9). |
| G7 | One shared rate limiter per GHL counter, across all callers (§15) [WH26·D]. |
| G8 | One `Version` value for the whole integration where the docs allow it, set per endpoint in one table (§1.4) [AU08·D]. |

### 1.4 API version and endpoint table
GHL sets the API version per request in a `Version` header [AU02·D]. The Versioning page lists v3 (2026-06-11),
2023-02-21, 2021-07-28, 2021-04-15 and legacy, all "Supported Until: TBD", and each endpoint page states which values
it accepts [AU03·D]. The 2021-07-28 pages say that version's docs are no longer maintained [AU04·D]; a retired version
header will be rejected, and what a missing header does is not stated [AU05·D]. The docs index says never to mix
versions in one integration [AU08·D], and the help center says to use the value each endpoint page gives [AU06·D].

**Choice: `v3` for every endpoint**, because the current reference pages for the endpoints we use list only `v3`
[AU07·D] [CO02·D] [OP01·D] [CA10·D]. Known contradictions: HighLevel's own PIT example creates a contact with
`2021-07-28` [CO03·D], and the GitHub OpenAPI file lists only `2021-04-15` for free slots and appointments [CA10·D].
Whether the live API accepts either value on one endpoint is untested [AU07·D] → E01. Parameter names change with the
version (opportunity search: `location_id` on 2021-07-28, `locationId` on v3 [OP06·D]; `/oauth/locationToken` versus
`/oauth/location-token` [AU22·D] [AU23·D]), so the version and the request builder are one unit: changing a version
means changing its builder and its contract test together. We always send the header.

| ID | Method and path (v3) | Scope | Token | Our use | Effect | Claims |
|---|---|---|---|---|---|---|
| E-01 | `POST /oauth/token` | none (client id and secret) | none | code exchange, refresh | auth | [AU12·D] [AU13·D] |
| E-02 | `POST /oauth/location-token` (2021-07-28: `/oauth/locationToken`) | `oauth.write` | Company | mint a location token; a rejected mint confirms an uninstall (§14.4) | auth | [AU22·D] [AU23·D] |
| E-03 | `GET /oauth/installed-locations` (2021-07-28: `/oauth/installedLocations`) | `oauth.readonly` | Company | list installs (§2.2, §14.4) | read | [AU24·D] |
| E-04 | `GET /locations/{locationId}` | `locations.readonly` | Location | name and timezone check | read | [CA30·D] [AU27·D] |
| E-05 | `GET /locations/{locationId}/customFields?model=contact` (or `opportunity`) | `locations/customFields.readonly` | Location | find our field ids | read | [CO25·D] [OP24·D] |
| E-06 | `GET /contacts/search/duplicate` | `contacts.readonly` | Location | dedupe by email or phone | read | [CO11·D] [CO12·D] |
| E-07 | `POST /contacts/search` | `contacts.readonly` | Location | marker search (read-only POST) | read | [CO04·D] [CO08·D] |
| E-08 | `GET /contacts/{contactId}` | `contacts.readonly` | Location | read-back, gone check | read | [CO01·D] |
| E-09 | `POST /contacts/` | `contacts.write` | Location | create contact | write | [CO13·D] [CO32·D] |
| E-10 | `PUT /contacts/{contactId}` | `contacts.write` | Location | fill empty email or phone only | write | [CO15·D] |
| E-11 | `POST /contacts/{contactId}/tags` | `contacts.write` | Location | add tags | write | [CO21·D] |
| E-12 | `POST /contacts/{contactId}/notes` | `contacts.write` | Location | attribution note | write | [CO22·D] |
| E-13 | `GET /contacts/{contactId}/notes` | `contacts.readonly` | Location | note reconciliation | read | [CO22·D] |
| E-14 | `GET /opportunities/pipelines?locationId=` | `opportunities.readonly` | Location | pipeline and stage discovery | read | [OP13·D] [OP04·D] |
| E-15 | `GET /opportunities/search` | `opportunities.readonly` | Location | search before create, reconcile | read | [OP07·D] [OP06·D] |
| E-16 | `GET /opportunities/{id}` | `opportunities.readonly` | Location | read-back, staff-change check | read | [OP02·D] [OP26·D] |
| E-17 | `POST /opportunities/` | `opportunities.write` | Location | create opportunity (one per contact per pipeline) | write | [OP16·D] [OP17·D] [OP34·D] |
| E-18 | `PUT /opportunities/{id}` | `opportunities.write` | Location | stage, value, custom fields | write | [OP20·D] |
| E-19 | `GET /calendars?locationId=` | `calendars.readonly` | Location | calendar discovery | read | [CA01·D] |
| E-20 | `GET /calendars/{calendarId}/free-slots` | `calendars.readonly` | Location | availability | read | [CA05·D]–[CA09·D] |
| E-21 | `GET /calendars/events` | `calendars/events.readonly` | Location | reconcile by time window | read | [CA23·D] [CA42·LIVE] |
| E-22 | `POST /calendars/events/appointments` | `calendars/events.write` | Location | book | write | [CA11·D] [CA12·D] [CA40·D] |
| E-23 | `GET /calendars/events/appointments/{eventId}` | `calendars/events.readonly` | Location | verify | read | [CA21·D] [CA41·LIVE] |
| E-24 | `PUT /calendars/events/appointments/{eventId}` | `calendars/events.write` | Location | cancel by status | write | [CA20·D] (response shape UNVERIFIED) |

**Never called** (the client refuses them by construction): `POST /contacts/upsert` (§6), `POST /opportunities/upsert`
[OP21·D] [OP22·I], `PUT /opportunities/{id}/status` (GD12), `POST|PUT|DELETE /opportunities/pipelines*` (deleting a
pipeline deletes all its opportunities irreversibly [OP05·D]), `DELETE /calendars/events/{eventId}` [CA22·D] (we cancel
by status and keep the record), `POST /calendars/events/block-slots` [CA24·D], `DELETE /contacts/{id}/tags`, every
conversations endpoint, `POST /users`. All hosts other than `services.leadconnectorhq.com` [AU01·D] are refused.

### 1.5 Consistency with master spec §2.7
Master §2.7 defines `CalendarProvider` and a booking discipline and says "this spec names no GHL endpoint". This spec
fills that in and keeps master §2.7's model. Where it differs, it says so here:

| # | Master §2.7 | This spec | Why |
|---|---|---|---|
| M1 | `findByOperationKey(dealershipId, operationKey)` | Same name, plus an optional `hint` (start, end, contact, calendar, marker) | GHL has no idempotency key or "our key" field [CA36·D]; the lookup is a time-window read matched on calendar, contact, start and a marker in the title (§12) |
| M2 | `book()` takes lead id and slot | The GHL provider first needs a confirmed GHL contact id (§5) | `contactId` is required on appointment create [CA11·D] (unlike opportunity create, where it is optional [OP16·D]) |
| M3 | Step 3: a "slot taken" error the provider states before creating → `FAILED` | GHL documents no conflict status or body [CA12·D] [CA17·I]. We conclude "slot taken" only after GHL answered 400 or 422 (a refusal), plus a read showing our booking absent and a fresh free-slots read without the slot (§13), or when another booking of ours holds the slot (§11.3 slot-hold check). A 403 or 404 is a refusal too, but never "slot taken" (M10). Any other failed or unclear answer is `UNKNOWN`, with no slot-gone inference | Undocumented error shape |
| M4 | Step 4: absence → `FAILED` only if the provider documents consistent reads | GHL documents no read consistency for calendar events (contact search is documented as eventually consistent [CO06·D]); absence never auto-resolves until E19 measures it; an operator confirms | Same rule, applied |
| M5 | `cancel(externalAppointmentId)` | `cancel(dealershipId, externalAppointmentId)`: a `PUT` with `appointmentStatus: cancelled`, ledgered and read back; `DELETE` is not used | The dealership is needed to resolve the credential through the `ACTIVE` link (X3) and to scope the id lookup by location (X5). Cancelling by status keeps the record, and the help center says cancelled frees the slot [CA33·D] |
| M6 | `lead_events.kind` list | Adds `APPOINTMENT_CHANGED` (staff changed our booking in GHL) | §12 V2 |
| M7 | `exceptions.kind` list (master §7.5) | Adds the `GHL_*` kinds in §18 | Recovery routing |
| M8 | `appointments` columns | Adds GHL columns by `ALTER TABLE` (§12) | Verification state |
| M9 | Build item 7: "contract tests against GHL's documented sandbox, if one exists" | The research found no documented GHL sandbox product; staging is a Dreidas-owned test sub-account (§22.2) | Evidence |
| M10 | `BOOKING_RESULT` is booked, slot taken or unknown (master §2.5) | Adds `failed`: GHL refused the create for a reason other than the slot (403, 404, a 400 or 422 with the slot still free, contact gone: `ProviderRejectedError`). The appointment goes `FAILED` and the conversation `NEEDS_HUMAN` (`resume_state = SCHEDULING`) with `LEAD_NEEDS_HUMAN` plus the GHL exception, never back to `SCHEDULING` with new slots | A permission or configuration refusal would repeat on every slot, so re-offering would loop |

Unchanged: the key `book:<lead_id>:<slot_id>`, `appointments` states, one open appointment per lead, slot ids of at
most 16 characters (master §2.6 schema), confirmation as an ordinary `SEND_REPLY`.

---

## 2. Authentication and permissions

### 2.1 Modes
| Mode | What | Facts | Use |
|---|---|---|---|
| A. Sub-account Private Integration token (PIT) | A static token created in the sub-account's settings, limited to the scopes picked for it | Static, changes only when rotated in the UI, sent in `Authorization` [AU35·D]; exists at agency and sub-account level, scopes editable without a new token, up to 20 per level [AU36·D]; rotate every 90 days with a 7-day overlap [AU37·D]; agency admins can create them by default [AU38·D] | Pilot (GD2) |
| B. Marketplace app, Sub-account target, OAuth 2.0 Authorization Code | One Dreidas app installed into each location | Authorization Code grant [AU09·D]; target user cannot change once set, bulk install is mandatory for new apps [AU29·D]. A sub-account user's install, and an agency user's non-bulk install, give a Location token. Only a bulk install (`isBulkInstallation: true`) gives a Company token, after which the developer lists installed locations and exchanges per location [AU30·D]. The two docs pages disagree for an edge case, so code branches on `userType` in the token response [AU31·I] | Second dealership onward, and webhooks |
| Not used | API v1 keys; agency PIT on sub-account endpoints; `client_credentials` | v1 reached end of support 2025-12-31 [AU40·D] and new v1 keys cannot be created [AU41·D]; an agency PIT is only shown reading `GET /locations/:id` [AU39·D] (E28); `client_credentials` is listed but not explained [AU13·D] | — |

The research's own reading [AU43·I]: a per-dealership integration fits a Sub-account-target app keyed by location,
and a single-dealership pilot can use a sub-account PIT. Whether PIT mode can subscribe to webhooks is not covered by
the research: UNVERIFIED (E27). This spec assumes PIT mode is polling-only.

The `Authorization` header is `Bearer <token>`. The developer portal samples use `Bearer`, some help-center samples
omit it [AU35·D]; the reference pages' auth definition uses Bearer [AU35·D].

### 2.2 OAuth install flow (mode B)
1. A platform admin, or a tenant admin for their own tenant's GHL account (X8), presses "Connect GHL agency" (or
   "Connect GHL location") in the dashboard. The cloud inserts a `ghl_oauth_sessions` row (sha256 of a random nonce,
   staff user, the tenant the connection is for, expires in 10 minutes, one open per staff user) and redirects the
   browser to the app's Installation URL, copied from the app's Advanced Settings > Auth [AU10·D]. The GitHub docs
   give the template `https://marketplace.gohighlevel.com/v2/oauth/chooselocation?response_type=code&redirect_uri=…&client_id=…&scope=…`
   [AU10·D]. Whether a `state` parameter round-trips is not in the research: UNVERIFIED (E05). Until E05 says yes, the
   callback is bound to the staff session cookie plus the open session row, not to `state` alone.
2. GHL redirects to `GET /v1/ghl/oauth/callback?code=…` [AU11·D]. The logger already redacts a `code` key (REPO
   `src/shared/log.ts`).
3. The cloud calls E-01 with `grant_type=authorization_code`, `client_id`, `client_secret`, `code`, `redirect_uri`,
   header `Version: v3`, body `application/x-www-form-urlencoded`, the only request content type the v3 reference
   page lists [AU13·D]. The OAuth 2.0 overview page disagrees: its code-exchange example sends
   `Content-Type: application/json`, while its refresh example is form-encoded [AU14·D]. We follow the reference
   page → E02.
4. The response carries `access_token`, `token_type`, `expires_in`, `refresh_token`, `scope` (space-separated),
   `userType` (Location or Company), `locationId` (location tokens only), `companyId`, `userId`, `isBulkInstallation`
   and more [AU20·D]. Stored per §4, with `owner_tenant_id` copied from the session's `tenant_id` (X8). If the
   location already has a live link whose `owner_tenant_id` differs from the session's tenant, the callback stores
   nothing and audits `GHL_OWNER_CONFLICT`.
5. `userType = Company`: page through E-03 (`companyId`, `appId`, `pageSize=100`, `restrictToUserLocations=false`,
   then `pageToken` = `pagination.nextPageToken` while `pagination.hasNextPage`) [AU24·D], and insert one
   `ghl_location_links` row in `PENDING_MAPPING`, with `owner_tenant_id` from the Company credential (X8), for each
   item in `items[]` (location id in `_id`) whose `isInstalled` is `true`. We send `restrictToUserLocations=false`
   explicitly: when true it "restricts the list to locations the current user has access to (for restricted agency
   admins and account admins)" [AU24·D], and a bulk install's listing must not shrink to the installing user's
   locations. We do **not** send `isInstalled`. The page describes it as "Filters out location which are installed
   for specified app under the specified company", which can be read as the opposite of what we want, and the rest
   of the `restrictToUserLocations` description (paraphrased by the fetch tool) suggests that `isInstalled=false`
   lists the locations without the app. So we filter on the response instead. The response field is optional
   ("Check if the requested app is installed for following location"), and an item without it is listed for the
   admin as "install unconfirmed". The E-02 mint on mapping (step 6) confirms it, because minting a token for a
   location without an install should fail (inferred). E05 records what the flag does. `userType = Location`: one
   credential and one link row for the returned `locationId`; a location that already has a live link (a mode A to
   mode B cut-over, §4.5) keeps that link, whose owner must match.
6. A platform admin, or a tenant admin of the link's `owner_tenant_id`, maps each pending location to exactly one
   dealership of that tenant, or of any tenant when the owner is NULL (§3, X8). Nothing is mapped by name
   automatically. On mapping (company mode) the cloud mints a location token with E-02 (`companyId`, `locationId`,
   form-encoded, Company token in `Authorization`) [AU22·D] [AU23·D], whose response includes a refresh token for
   that location [AU22·D]; reads E-04; then sets the link `ACTIVE`.
7. Later installs (future locations, SaaS plans) arrive as `INSTALL` webhooks [AU30·D] [AU32·D] [AU33·D] and go back
   through step 5; E-03 is the confirmation, the webhook only the trigger (G4). They are routed by event type before
   any link lookup, because a new location has no link yet (§14.3 step 7).

```sql
CREATE TABLE ghl_oauth_sessions (
  session_id     text PRIMARY KEY,                               -- gos_<id>
  tenant_id      text REFERENCES tenants(tenant_id),             -- the tenant the connection is for (X8); NULL for a Dreidas agency
  staff_user_id  text NOT NULL REFERENCES staff_users(user_id),
  nonce_sha256   text NOT NULL UNIQUE,                           -- the nonce itself is never stored
  expires_at     timestamptz NOT NULL,                           -- created + 10 minutes
  used_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ghl_oauth_one_open_per_staff ON ghl_oauth_sessions(staff_user_id) WHERE used_at IS NULL;
```
An expired unused row is deleted by the 5-second sweep, which frees the index for the next attempt.

The redirect is a browser redirect, so OAuth can complete with the pilot cloud on the owner's network (D20) if the
admin's browser reaches the registered redirect URI. Whether GHL accepts a private-network or IP redirect URI is
UNVERIFIED (E05). Webhooks are different: GHL must reach us (§14, GD9).

### 2.3 Token kinds per call
A Company (agency) token runs agency APIs, a Location token runs sub-account APIs such as creating a contact
[AU21·D]. Every sub-account endpoint we call is documented with a Sub-Account token [AU07·D] [CO01·D] [OP03·D]
[CA05·D] [CA11·D]. The endpoint table (§1.4) declares the token kind of each endpoint, and the client takes a branded
`AccessToken<'company' | 'location'>` (§21): a Company token on a location endpoint is a compile error and, at
runtime, an exception thrown before any network I/O (T-G02). The Company token is used only by E-02 and E-03.

### 2.4 Scopes (least privilege)
Scopes are locked once an app version is live; adding one needs a new draft version [AU28·D]. The OAuth FAQ says
only to "add the scope needed for the webhook event under the scopes section" [AU26·D]. The mapping of events to
scopes comes from HighLevel's GitHub scope table [AU26·D], which also supplies the classification below. That table
was last committed 2025-05-04, so it may be stale against v3 [AU25·D] [AU27·D]. The endpoint pages cited in §1.4
complete the picture.

| Scope | Token | Why | Endpoints / events |
|---|---|---|---|
| `contacts.readonly` | Location | lookup, read-back; `ContactDelete` event [AU26·D] | E-06, E-07, E-08, E-13 |
| `contacts.write` | Location | create, fill, tags, notes | E-09–E-12 |
| `opportunities.readonly` | Location | pipelines, search, read; opportunity events [AU26·D] | E-14–E-16 |
| `opportunities.write` | Location | create, stage, value | E-17, E-18 |
| `calendars.readonly` | Location | calendars, free slots | E-19, E-20 |
| `calendars/events.readonly` | Location | event reads | E-21, E-23 |
| `calendars/events.write` | Location | book, cancel | E-22, E-24 |
| `locations.readonly` | Location or Agency [AU27·D] | timezone and name | E-04 |
| `locations/customFields.readonly` | Location | field ids [CO25·D] | E-05 |
| `oauth.readonly` | Company only [AU27·D] | installed locations | E-03 |
| `oauth.write` | Company only [AU27·D] | location tokens | E-02 |

Not requested: `calendars.write`, `pipelines.*` [OP04·D], `locations.write`, `locations/customFields.write`, any
`conversations*` scope, `users.*`. Which scope the appointment webhook events need is UNVERIFIED (E25). No row of
the GitHub scope table lists an `Appointment*` event, while its `calendars/events.readonly` row lists endpoints only
[AU26·D]. The scope string returned at token time is stored in `granted_scopes`; a missing required scope raises
`GHL_SCOPE_MISSING` (§18) before any call.

### 2.5 Re-authorization triggers
A credential goes to `REAUTH_REQUIRED` (exception `GHL_AUTH_REQUIRED`, §18) when a refresh fails with an auth error,
or when a request still gets 401 with a freshly refreshed token; a confirmed `UNINSTALL` (§14.4) sets it `REVOKED`
instead. The documented 401 body for contacts
is `{statusCode, message: "Invalid token: access token is invalid", error: "Unauthorized"}` [CO27·D]; the body of a
refresh rejected because the token was already used is not documented [AU18·I] → E03. While a credential needs
re-authorization, its operations stay `PREPARED` (nothing is failed), and availability calls raise
`ProviderUnavailableError` so the lead engine never offers invented times.

---

## 3. Multi-dealership location mapping

### 3.1 Options
| Option | Description | Verdict |
|---|---|---|
| A | One GHL location (sub-account) per dealership | **Recommended (GD3).** Rate limits are counted per location [WH21·D], contact dedupe settings are per location [CO16·D] [CO29·D], the location has its own timezone [CA30·D], uninstall is per location [AU34·D], GHL's user access is per sub-account [AU42·D], and the research proposes location id as the tenant key [AU43·I]. |
| B | One shared location for several dealerships, split by calendar, pipeline and tags | Not supported. GHL dedupe would merge buyers of different dealerships into one contact, one location timezone would serve all, and one counter would serve all. |
| C | One location per salesperson | Not supported. Dealership data would be split per employee. |

Dreidas tenants are dealer groups and dealerships sit under them (REPO `0001_init.ts`). A Dreidas-operated GHL agency
(GD1 option A) can hold sub-accounts of several tenants, so its Company credential is platform-level (`tenant_id`
NULL, like a `platform_admin` staff user), and its unmapped locations are platform-owned (`owner_tenant_id` NULL). A
dealer group's own agency is tenant-level, and its unmapped locations are owned by that tenant (X8).

### 3.2 Tables (proposed migration `0005_ghl`; master reserves `0003_lead_engine` and `0004_exceptions`)
**Tenant consistency, a new pattern.** REPO `0001_init.ts` gives every table separate single-column foreign keys to
`tenants` and `dealerships`. That pattern cannot stop a row from pairing tenant A with a dealership of tenant B.
`0005_ghl` therefore adds a pair key to `dealerships`, and every GHL table that carries both columns references the
pair. GHL tables that carry a `link_id` also reference the link's (`link_id`, `dealership_id`) pair, or
(`link_id`, `dealership_id`, `ghl_location_id`) when they carry the location, so a row cannot point at another
dealership's link or name a location other than its link's. References to leads, vehicles, listings, appointments
and opportunity rows go through (id, `dealership_id`) pair keys as well, so a GHL row of dealership A cannot point at
dealership B's lead or opportunity row. This hardens the existing pattern; it does not correct a bug. With the
default `MATCH SIMPLE`, a row whose `dealership_id` is NULL (the exceptions in §19 X1) is not checked against the
pair, and a NULL reference (a `ghl_operations` row without a lead, say) checks nothing. An unmapped link or
credential has no tenant, so `owner_tenant_id` records whose it is (X8).
```sql
ALTER TABLE dealerships ADD CONSTRAINT dealerships_id_tenant UNIQUE (dealership_id, tenant_id);
-- (id, dealership_id) pair keys on the tables GHL rows point at (§19 X1).
ALTER TABLE leads        ADD CONSTRAINT leads_id_dealership        UNIQUE (lead_id, dealership_id);
ALTER TABLE vehicles     ADD CONSTRAINT vehicles_id_dealership     UNIQUE (vehicle_id, dealership_id);
ALTER TABLE listings     ADD CONSTRAINT listings_id_dealership     UNIQUE (listing_id, dealership_id);
ALTER TABLE appointments ADD CONSTRAINT appointments_id_dealership UNIQUE (appointment_id, dealership_id);  -- master §2.4

CREATE TABLE ghl_location_links (
  link_id            text PRIMARY KEY,                               -- gll_<id>
  tenant_id          text REFERENCES tenants(tenant_id),             -- NULL while unmapped (see the CHECKs)
  dealership_id      text,                                           -- NULL while unmapped (see the CHECKs)
  owner_tenant_id    text REFERENCES tenants(tenant_id),             -- who may map it (X8); NULL = Dreidas platform
  install_generation integer NOT NULL DEFAULT 1,                     -- +1 on every install seen: the §14.4 link fence
  ghl_location_id    text NOT NULL,
  ghl_company_id     text,
  environment        text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  state              text NOT NULL CHECK (state IN ('PENDING_MAPPING', 'ACTIVE', 'PAUSED', 'UNINSTALLED')),
  location_name      text,          -- as GHL reports it (E-04); shown to the admin when mapping
  location_timezone  text,          -- as GHL reports it (E-04); compared with dealerships.timezone (§10)
  dup_policy         text NOT NULL DEFAULT 'UNKNOWN'
                     CHECK (dup_policy IN ('UNKNOWN', 'DUPLICATES_ALLOWED', 'EMAIL_FIRST', 'PHONE_FIRST')),
  default_country    text NOT NULL DEFAULT 'US',   -- for E.164 phone normalization (§6)
  paused_reason      text,
  mapped_by          text REFERENCES staff_users(user_id),
  mapped_at          timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  UNIQUE (link_id, dealership_id),                                   -- target of ghl_dealership_config's link key
  UNIQUE (link_id, dealership_id, ghl_location_id),                  -- target of the other child tables' link key
  -- PENDING_MAPPING always has no dealership; UNINSTALLED may have none (uninstalled before it was ever mapped);
  -- ACTIVE and PAUSED always have one.
  CHECK (state <> 'PENDING_MAPPING' OR dealership_id IS NULL),
  CHECK (state NOT IN ('ACTIVE', 'PAUSED') OR dealership_id IS NOT NULL),
  CHECK ((tenant_id IS NULL) = (dealership_id IS NULL)),
  -- A tenant-owned location can be mapped only to that tenant's dealerships (X8).
  CHECK (owner_tenant_id IS NULL OR tenant_id IS NULL OR tenant_id = owner_tenant_id)
);
-- A location belongs to at most one dealership, and a dealership has at most one live location.
CREATE UNIQUE INDEX ghl_links_one_per_location ON ghl_location_links(ghl_location_id) WHERE state <> 'UNINSTALLED';
CREATE UNIQUE INDEX ghl_links_one_per_dealership ON ghl_location_links(dealership_id) WHERE state IN ('ACTIVE', 'PAUSED');

-- What the operator set up in GHL for this dealership, as we last verified it.
CREATE TABLE ghl_dealership_config (
  dealership_id          text PRIMARY KEY,
  tenant_id              text NOT NULL REFERENCES tenants(tenant_id),
  link_id                text NOT NULL,
  calendar_id            text NOT NULL,
  calendar_type          text NOT NULL CHECK (calendar_type IN ('event', 'personal', 'round_robin')),
  slot_duration_min      integer NOT NULL CHECK (slot_duration_min BETWEEN 15 AND 240),
  min_lead_minutes       integer NOT NULL DEFAULT 60,
  pipeline_id            text NOT NULL,
  stage_map              jsonb NOT NULL,     -- {"NEW": "<stageId>", "ENGAGED": "...", "BOOKED": "...", "SHOWED": "..."}
  custom_field_ids       jsonb NOT NULL,     -- {"contact.lead_ref": "<id>", "opportunity.lead_id": "<id>", ...} (§8)
  create_contact_at      text NOT NULL DEFAULT 'ENGAGED' CHECK (create_contact_at IN ('NEW', 'ENGAGED', 'BOOKING')),  -- GD5
  opp_dup_setting        text NOT NULL DEFAULT 'UNKNOWN'
                         CHECK (opp_dup_setting IN ('UNKNOWN', 'OFF', 'ON')),  -- "Allow Multiple Opportunities per Contact" (§7.3)
  appointment_status     text NOT NULL DEFAULT 'confirmed' CHECK (appointment_status IN ('new', 'confirmed')),     -- GD14
  to_notify              boolean NOT NULL DEFAULT false,                                                            -- GD7
  address_text           text NOT NULL,      -- put on the appointment and in the buyer's confirmation
  sync_enabled           boolean NOT NULL DEFAULT false,
  config_version         integer NOT NULL DEFAULT 1,
  verified_at            timestamptz,        -- last drift check that matched (§18)
  updated_by             text REFERENCES staff_users(user_id),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (link_id, dealership_id) REFERENCES ghl_location_links(link_id, dealership_id)
);
```
`dup_policy` is entered by the operator at onboarding from Settings > Business Profile > Contact Deduplication
Preferences [CO29·D]: the research found no API that reads that setting. `opp_dup_setting` is likewise entered from
Sub-Account Settings > Objects > Opportunities, "Allow Multiple Opportunities per Contact" [OP33·D]. No API that
reads it was found. v1 works either way (§7.3 rule 1).

### 3.3 Mapping procedure (onboarding checklist)
1. The location appears in `PENDING_MAPPING` (install, or PIT entry for mode A) with its `owner_tenant_id`, copied
   from the OAuth session, the PIT entry or the parent Company credential (X8).
2. A platform admin, or a tenant admin of the link's `owner_tenant_id`, picks the dealership. Tenant admins see only
   their own tenant's pending links and dealerships; a link with `owner_tenant_id` NULL is shown to platform admins
   only and may go to any tenant's dealership (GD1 A). The screen shows GHL's location name and timezone next to
   the dealership's name and timezone; a timezone mismatch blocks mapping (§10 T4).
3. The admin picks the calendar (from E-19), the pipeline and stages (E-14) and the custom fields (E-05). The cloud
   stores ids, never names.
4. The admin enters `dup_policy`, `opp_dup_setting`, `address_text` and the GD5/GD7/GD14 choices, and sets
   `environment`.
5. The cloud runs the drift check (§18) once; it must pass before `sync_enabled` can be turned on.

A dealership without an `ACTIVE` link keeps using master's `internal` calendar provider or none. The same buyer at two
dealerships becomes two GHL contacts in two locations: there is no cross-location dedupe, by design.

---

## 4. Credential storage and rotation

### 4.1 Table and encryption
```sql
CREATE TABLE ghl_credentials (
  credential_id         text PRIMARY KEY,                             -- ghc_<id>
  tenant_id             text REFERENCES tenants(tenant_id),           -- NULL for a Dreidas-operated agency credential,
  dealership_id         text,                                         -- and for a location credential until it is mapped
  owner_tenant_id       text REFERENCES tenants(tenant_id),           -- X8: who it belongs to; NULL = Dreidas platform
  kind                  text NOT NULL CHECK (kind IN ('OAUTH_COMPANY', 'OAUTH_LOCATION', 'PIT_LOCATION')),
  ghl_company_id        text,
  ghl_location_id       text,
  parent_credential_id  text REFERENCES ghl_credentials(credential_id),  -- the Company credential a location token came from
  app_client_id         text,                       -- not secret; NULL for PITs
  granted_scopes        text[] NOT NULL DEFAULT '{}',
  status                text NOT NULL CHECK (status IN ('ACTIVE', 'REFRESHING', 'REFRESH_UNKNOWN', 'ROTATING',
                                                        'REAUTH_REQUIRED', 'REVOKED')),
  generation            integer NOT NULL DEFAULT 1, -- +1 on every successful token change: the compare-and-set fence
  key_id                text NOT NULL,              -- which encryption key wrote the ciphertexts
  access_ct             bytea,                      -- AES-256-GCM: access token or PIT
  refresh_ct            bytea,                      -- AES-256-GCM: refresh token (NULL for PITs)
  next_access_ct        bytea,                      -- PIT rotation: the new token during the overlap
  alt_access_ct         bytea,                      -- the losing pair of a double-success refresh (§4.3); a guess, E03
  alt_refresh_ct        bytea,
  access_expires_at     timestamptz,                -- now() + expires_in at receipt; NULL for PITs
  refresh_issued_at     timestamptz,
  rotation_due_at       timestamptz,                -- PIT: created + 90 days [AU37·D]
  refresh_lock_owner    text,
  refresh_lock_until    timestamptz,
  refresh_prior_status  text,                       -- the status before REFRESHING, restored when a lock is released unused
  last_error            text,                       -- status code and GHL message only, never a token
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CHECK ((kind = 'OAUTH_COMPANY') = (ghl_location_id IS NULL)),
  CHECK (kind = 'OAUTH_COMPANY' OR (tenant_id IS NULL) = (dealership_id IS NULL)),
  CHECK (kind <> 'OAUTH_COMPANY' OR dealership_id IS NULL),
  CHECK (owner_tenant_id IS NULL OR tenant_id IS NULL OR tenant_id = owner_tenant_id),
  CHECK (kind <> 'OAUTH_COMPANY' OR owner_tenant_id IS NOT DISTINCT FROM tenant_id)
);
CREATE UNIQUE INDEX ghl_credentials_one_live_per_location ON ghl_credentials(ghl_location_id)
  WHERE ghl_location_id IS NOT NULL AND status <> 'REVOKED';
CREATE UNIQUE INDEX ghl_credentials_one_live_company ON ghl_credentials(app_client_id, ghl_company_id)
  WHERE kind = 'OAUTH_COMPANY' AND status <> 'REVOKED';
```
- Ciphertexts use AES-256-GCM (`node:crypto`), a fresh 12-byte IV each, and additional data
  `credential_id|kind|generation|field`, so a ciphertext copied to another row or field fails to decrypt.
- The key comes from a file named by `META_LISTER_GHL_KEK_FILE` (32 bytes, mode 0600), never from the database, so the
  pilot database backups (D21) hold only ciphertext. `key_id` allows a re-encryption job when the key changes.
- The OAuth client secret comes from `META_LISTER_GHL_CLIENT_SECRET_FILE`. Neither secret is ever in a job payload,
  a `ghl_operations` payload, an exception, an audit row or a log line (§20).
- `REVOKED` sets every ciphertext (`access_ct`, `refresh_ct`, `next_access_ct`, `alt_access_ct`, `alt_refresh_ct`) to
  NULL.
- A reinstall or a re-mint for a location that already has a live credential updates that row in place: new
  ciphertexts, `generation + 1`, `ACTIVE`. It never inserts a second row, so `generation` also fences a stale
  uninstall (§14.4).
- `owner_tenant_id` is copied from the OAuth session (code exchange) or the PIT entry, and from the parent for a
  minted location credential; a Company credential's equals its `tenant_id`. It is set at insert and never changed,
  so an unmapped credential still says whose it is (X8).

### 4.2 Access token lifetime (mode B)
Access tokens expire after 86,399 seconds; some samples show 86400, so we use the `expires_in` of each response
[AU15·D]. A refresh token is valid for up to a year or until used [AU16·D] [WH30·D]; using it invalidates it and the
response carries a new one, which must replace the stored one [AU17·D]. HighLevel's FAQ pattern is: on an expired
token, refresh, save both new tokens, retry [AU19·D]. Our rules:
- Proactive refresh when less than 15 minutes or 10% of the lifetime remains.
- Reactive refresh on a 401, at most once per request (§16).
- Keep-alive refresh every 30 days for an idle credential, so no refresh token reaches its one-year limit, and so a
  silent revocation shows up as an exception instead of at booking time.

### 4.3 Single-flight refresh
Refresh tokens are single-use and no reuse grace period or concurrent-refresh behaviour is documented, so two
refreshers on one install could leave one holding a dead token [AU18·I]. Refresh is serialized per credential twice:
in-process (one shared promise) and across processes (a lease on the row). No HTTP call runs inside a transaction (G1).

```
refresh(credentialId, reason, staleGeneration):     # staleGeneration = the generation of the token the caller holds
  if inflight[credentialId] exists: return it                              # one promise per credential per process
  inflight[credentialId] = run():
    loop for at most 60 s:
      row = UPDATE ghl_credentials
              SET status = 'REFRESHING', refresh_prior_status = status,     # SET reads the old row: prior status kept
                  refresh_lock_owner = :me, refresh_lock_until = now() + interval '60 seconds'
            WHERE credential_id = :id AND status IN ('ACTIVE', 'REFRESH_UNKNOWN')
              AND (refresh_lock_until IS NULL OR refresh_lock_until < now())
            RETURNING generation, refresh_ct, access_expires_at              # short transaction, committed
      if row: break
      wait 500 ms; reread; if generation > staleGeneration: return the new token   # another process refreshed
      if status IN ('REAUTH_REQUIRED', 'REVOKED'): throw ProviderUnavailableError  # at once, no 60 s wait (§2.5)
    if no row after 60 s: throw ProviderUnavailableError                     # callers' operations stay PREPARED
    g = row.generation
    if g > staleGeneration                                                   # refreshed between our read and our lock
       or (reason = 'proactive' and row.access_expires_at > now() + 15 min):
      release: UPDATE ... SET status = refresh_prior_status, refresh_lock_owner = NULL, refresh_lock_until = NULL
               WHERE credential_id = :id AND refresh_lock_owner = :me
      return current token
    response = POST /oauth/token grant_type=refresh_token, user_type = the credential's userType
               (timeout 15 s, no automatic retry)
    on 200:  UPDATE ... SET access_ct, refresh_ct, access_expires_at = now() + expires_in, generation = generation + 1,
                           status = 'ACTIVE', refresh_lock_owner = NULL, refresh_lock_until = NULL
             WHERE credential_id = :id AND generation = :g                   # compare-and-set, not owner-bound
             if 0 rows: another refresh with the same old token also succeeded (only after a lock takeover).
                        GUESS, not a known-safe default: which pair GHL still honours is unknown (E03). Keep the
                        stored pair primary, store ours as alt_access_ct / alt_refresh_ct, audit
                        REFRESH_DOUBLE_SUCCESS. The first 401 on the primary access token, or the first rejected
                        refresh of the primary refresh token, tries the alternate once before the REFRESH_UNKNOWN
                        rules below. Return the stored token.
    on 400/401 with a body:  UPDATE ... SET status = 'REAUTH_REQUIRED' (or re-mint, below), lock NULL
                             WHERE credential_id = :id AND generation = :g AND refresh_lock_owner = :me
    on timeout, reset, 5xx:  UPDATE ... SET status = 'REFRESH_UNKNOWN', lock NULL   # the old token may be spent
                             WHERE credential_id = :id AND generation = :g AND refresh_lock_owner = :me
    a failure branch that updates 0 rows changes nothing: another process took the lock over or refreshed after us,
    and its result stands (audit REFRESH_LATE_FAILURE)
  finally: delete inflight[credentialId]
```
- The lock (60 s) outlives the HTTP timeout (15 s) by 45 s, so a lock can only be taken over after a long stall.
  `generation` stops a late writer from overwriting a newer pair. `generation` advances only on success. A late
  success is stored even after a takeover, because that response may hold the only pair GHL still honours. A late
  failure is never stored over another process's lock or result.
- The on-200 compare-and-set clears `refresh_lock_owner` and `refresh_lock_until` without an owner check, so a late
  success after a takeover also drops the new holder's lock while that holder's HTTP call is still in flight. That
  is safe because of the fences: the new holder's success misses `generation = :g` and takes the double-success
  branch, its failure updates miss both `generation = :g` and `refresh_lock_owner = :me`, and a third refresher that
  takes the freed lock starts from the stored, newer generation.
- **Crash while `REFRESHING`.** The lease's `WHERE` never matches a row left in `REFRESHING`, so the 5-second sweep
  (master §0.3) has its own reaper. A lock that passed `refresh_lock_until` is treated as a refresh whose outcome is
  unknown, because the old refresh token may already be spent:
  ```sql
  UPDATE ghl_credentials SET status = 'REFRESH_UNKNOWN', refresh_lock_owner = NULL, refresh_lock_until = NULL,
         last_error = 'LOCK_EXPIRED_DURING_REFRESH', updated_at = now()
   WHERE status = 'REFRESHING' AND refresh_lock_until < now();
  ```
  Waiting refreshers see `REFRESH_UNKNOWN` within 5 s and take the lock through the ordinary lease.
- **`user_type` on refresh.** The token page lists `user_type` as optional ("The type of token to be requested",
  Company or Location) and does not say when it is needed [AU13·D]. We send the `userType` we stored for the
  credential, on the inference that asking for the type we already hold cannot change the token kind. E03 also
  refreshes with and without `user_type`.
- `REFRESH_UNKNOWN`: the next attempt tries the stored refresh token once. If GHL rejects it: an `OAUTH_LOCATION`
  credential with an `ACTIVE` parent mints a fresh pair through E-02 (its response carries a refresh token [AU22·D]);
  an `OAUTH_COMPANY` credential, or a location installed directly by a sub-account user, goes to `REAUTH_REQUIRED`.
- Whether the previous access token keeps working after a refresh is UNVERIFIED (E04). Until E04 answers, calls during
  `REFRESH_UNKNOWN` keep using the old access token while its `access_expires_at` is in the future.

### 4.4 Company to location tokens
Location tokens are minted on mapping and whenever a location credential needs a new pair. E-02 runs with the Company
token under the company rate bucket (§15). Each location credential then refreshes on its own, so one location's
refresh trouble never touches another.

### 4.5 PIT rotation (mode A)
HighLevel recommends rotating PITs every 90 days; "rotate and expire later" keeps old and new tokens working for 7
days; "expire now" is for a compromised token; a token is shown only once [AU37·D].
1. `rotation_due_at = created_at + 90 days`. Exception `GHL_PIT_ROTATION_DUE` opens at day 80 (info) and is raised to
   warning at day 88.
2. The operator rotates in GHL ("expire later") and pastes the new token into a write-only dashboard field (never
   shown back). The cloud stores it in `next_access_ct`, status `ROTATING`.
3. The cloud calls E-04 with the new token. Success: `access_ct = next_access_ct`, `generation + 1`, `ACTIVE`, new
   `rotation_due_at`. Failure: stays on the old token, exception.
4. Compromise: "expire now" in GHL, then the same paste flow; until the paste, calls fail with 401 and operations wait.
Rotating a PIT keeps its burst counter [WH27·D], so the limiter key uses the credential id, never the token (§15).

**Cut-over from mode A to mode B (GD2).** `ghl_credentials_one_live_per_location` allows one live credential per
location, so a PIT and an OAuth credential never coexist, and the cut-over has a short gap with no usable credential.
The order:
1. Set the link `PAUSED` (`paused_reason = 'MODE_CUTOVER'`): new operations stay `PREPARED`, and availability raises
   `ProviderUnavailableError`, so no times are offered during the gap.
2. Wait until none of the link's operations is `SENT`.
3. Set the PIT credential `REVOKED` (ciphertexts NULL), audited as `MODE_CUTOVER` so that no `GHL_AUTH_REQUIRED`
   opens while the link is paused for it. The PIT stays valid in GHL for now.
4. Run the OAuth install for that location (§2.2). The callback attaches the new `OAUTH_LOCATION` credential to the
   existing link (same dealership, same owner), and E-04 with the new token must succeed.
5. Set the link `ACTIVE`. The waiting operations resume with their reconcile-first reads (§16.4). The rate buckets
   change from `pit:` to `app:` keys (§15.2).
6. The operator deletes the PIT in GHL.
If step 4 fails, the operator rotates the PIT in GHL and pastes the new token into the write-only PIT field (as in
rotation step 2), which stores it as a new PIT credential, and the link resumes in mode A. The gap lasts as long as
the install takes, so the cut-over is done outside the dealership's opening hours.

---

## 5. Contact lookup and creation

### 5.1 When
A lead becomes a GHL contact at the conversation stage set by `ghl_dealership_config.create_contact_at` (GD5:
`NEW`, `ENGAGED` or `BOOKING`), and always before a booking. A lead in `NEEDS_REVIEW` (listing unknown, REPO
`inbox.ts`) is never synced automatically.

### 5.2 What we send
Create is `POST /contacts/`, scope `contacts.write`, success 201; only `locationId` is required [CO13·D].
| Field | Value | Source | Evidence |
|---|---|---|---|
| `locationId` | link's location | `ghl_location_links` | [CO13·D] |
| `firstName`, `lastName` | buyer display name split at the first space (a one-word name goes in `firstName` only) | `leads.buyer_handle` | both are optional, nullable strings ("First name of the contact", "Last name of the contact"). The page also has `name`, "Full name of the contact" [CO32·D]. We do not send `name`, because how GHL combines it with the first and last name is not documented. E07 checks what is stored |
| `email`, `phone` | only when the buyer typed them and the lead engine stored them as structured fields | future lead-engine slot (GD4) | phone search needs the country code [CO07·D] |
| `customFields` | `[{ "id": <contact lead-ref field id>, "fieldValue": "<lead_id>" }]` | `custom_field_ids` | `id` or `key` plus `fieldValue` [CO23·D]; we use `id` because the schema requires it [CO24·I] |
| `tags` | `meta-lister`, plus `ml-testmarket` or `ml-fb-marketplace` from `accounts.platform` | §5.3 step 5 | the create body accepts `tags`, "List of tags to assign to the contact." [CO32·D]. On a new contact there are no tags to overwrite. The overwrite rule applies to update and upsert [CO20·D] |
Never sent: `name`, `dnd` and `dndSettings` [CO26·D], `assignedTo`, any field not in this table.

### 5.3 Algorithm (`ContactGateway.ensureContact(leadId)`)
1. **Local map.** An `ACTIVE` `ghl_contacts` row for the lead → done.
1a. **Local identity match** (only with an email or phone). If an `ACTIVE` `ghl_contacts` row in the same location
   has the same `phone_sha256` or `email_sha256` (§5.6), link to its contact (`match_basis = LOCAL_IDENTITY`) and
   call nothing. That row is written in the same transaction that confirms a create (§16.2), so this step does not
   depend on how quickly GHL's lookup reflects a create (E11).
2. **Duplicate lookup** (only with an email or phone): E-06 `GET /contacts/search/duplicate?locationId=…&email=…` or
   `&number=…`, URL-encoded (`+` as `%2B`) [CO11·D]. A non-null `contact` → link it with `match_basis` from
   `matchingField` (an email match is reported as `contactId` [CO12·D]). Linking writes nothing to the contact's fields.
   E11 checks this lookup right after a create.
3. **Marker search:** E-07 `POST /contacts/search` with `locationId`, `pageLimit: 10` and
   `filters: [{ "field": "customFields.<leadRefFieldId>", "operator": "eq", "value": "<lead_id>" }]` [CO04·D] [CO08·D].
   The docs' example uses `contains` on a custom field [CO08·D]; whether `eq` works on a text custom field is
   UNVERIFIED (E09). Fallback: `contains` and an exact compare in our code. The search index is eventually consistent
   ("a few seconds") [CO06·D], so this step proves absence only after the settle window (§16).
4. **Create:** ledgered `CONTACT_CREATE` (§16), then E-08 read-back that checks `locationId`, the marker field and
   the tags. The page documents a 201 whose body wraps the contact in `contact`, with the id at `contact.id`
   ("Unique identifier of the contact"). The response schema marks no field required [CO32·D]. A 2xx without a
   parseable `contact.id` is therefore still `UNKNOWN`, and step 3 resolves it. E07 confirms the shape on a live
   response.
5. **Tags and note:** a created contact got its tags in the create body (§5.2), and the read-back confirms them. A
   **linked** existing contact (steps 1a, 2 and 3) gets them through `CONTACT_TAG` on E-11 (body `{tags: string[]}`
   [CO21·D]), which adds tags and never replaces them. Every contact gets `CONTACT_NOTE` through E-12 (`body`
   required [CO22·D]): vehicle title, stock number, VIN, listing URL, Dreidas lead reference and the marker. No message
   text (GD4).

### 5.4 Responses on create
| Response | Meaning | Action |
|---|---|---|
| 201 with id | created | read-back, `CONFIRMED` |
| 400 while email or phone uniqueness is on for the location | rejected, nothing saved [CO14·D] | `REJECTED`, then step 2 again and link the existing contact |
| 400 / 422 otherwise | rejected [CO27·D] | `REJECTED`, exception with GHL's message strings |
| anything ambiguous | §18 | `UNKNOWN`, reconcile by steps 2 and 3 |

### 5.5 Updating a contact we did not create
We only fill an empty email or phone with E-10, after reading the contact. When additional emails or phones are sent,
the current primary must be included or it may be lost [CO15·D]; v1 never sends additional emails or phones. We never
change the name, tags field, DND or owner of an existing contact (G3).

### 5.6 Table
```sql
CREATE TABLE ghl_contacts (
  lead_id          text PRIMARY KEY,
  tenant_id        text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id    text NOT NULL,
  link_id          text NOT NULL,
  ghl_location_id  text NOT NULL,
  ghl_contact_id   text NOT NULL,
  match_basis      text NOT NULL CHECK (match_basis IN ('CREATED', 'LOCAL_IDENTITY', 'DUPLICATE_EMAIL',
                                                        'DUPLICATE_PHONE', 'DUPLICATE_OTHER', 'MARKER', 'OPERATOR')),
  phone_sha256     text,                       -- sha256 of the E.164 phone we sent or matched on (§6), else NULL
  email_sha256     text,                       -- sha256 of the normalized email, else NULL
  state            text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'GONE')),
  ghl_op_id        text,                       -- the CONTACT_CREATE operation, when we created it
  verified_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (link_id, dealership_id, ghl_location_id) REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id),
  FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id)
);
CREATE INDEX ghl_contacts_external ON ghl_contacts(ghl_location_id, ghl_contact_id);
CREATE INDEX ghl_contacts_phone ON ghl_contacts(ghl_location_id, phone_sha256) WHERE phone_sha256 IS NOT NULL;
CREATE INDEX ghl_contacts_email ON ghl_contacts(ghl_location_id, email_sha256) WHERE email_sha256 IS NOT NULL;
```
Several leads may point to one GHL contact (one buyer, two vehicles, same phone); one lead never points to two.

---

## 6. Contact deduplication

| Layer | Mechanism | What it guarantees |
|---|---|---|
| L1 | `ghl_contacts` primary key on `lead_id` and the operation key `ghl_contact:<lead_id>` (§17) | at most one resolution per lead |
| L2 | Local identity match (§5.3 step 1a) plus the lookup fence (below) on `dedupe_scope = contact:<location>:<sha256(normalized phone or email)>`, set only when the lead has one | two leads with the same phone or email do not both create. This rests only on our own rows, not on GHL's read consistency |
| L3 | GHL duplicate lookup E-06 | GHL's own rules: with "Allow Duplicate Contact" off, the global identifier is used; with it on, email first, then phone [CO11·D] |
| L4 | Marker custom field E-07 | finds our own creates after the index settles [CO06·D] |
| L5 | The location's dedupe setting | the help center scopes it to Zapier, forms, Facebook and Instagram and does not mention the API [CO30·D]; upsert follows it [CO16·D]; whether create follows it is not stated [CO13·D] → E08 |

**Why no upsert.** `POST /contacts/upsert` matches by the location's setting [CO16·D], which no API in the research
reads; when email matches one contact and phone another, it updates the first in the sequence and ignores the second
[CO17·D]; it overwrites the matched contact's fields, so a dealer's existing customer could get a Marketplace display
name; with neither email nor phone its behaviour is undocumented; its concurrency is undocumented; and it is not an
idempotency key [CO31·I]. Its `new` flag [CO19·D] and `createNewIfDuplicateAllowed` [CO18·D] do not change this. Upsert
can be reconsidered after E08.

**Same buyer, several leads.** `leads.buyer_handle` is the display name the platform shows, not a unique identity
(REPO `0001_init.ts`, `inbox.ts`). We never merge on names. Two leads without matching email or phone become two GHL
contacts; staff may merge them in GHL. The effect of a GHL merge on our map is not in the research: UNVERIFIED (E29).
Search never returns deleted contacts [CO09·D], so a deletion shows only through a read by id or a webhook: a mapped
contact that reads as gone (404 on E-08, or a `ContactDelete` webhook followed by that read) becomes `GONE`. We do
not recreate it automatically, because staff removed it on purpose (G3); a later booking for that lead raises
`ProviderRejectedError('CONTACT_GONE')` and an exception.

**Normalization.** Phones become E.164 with the link's `default_country` (the search needs the country code
[CO07·D]); emails are trimmed and lowercased; the email filter supports only `eq`, `not_eq`, `exists`, `not_exists`
[CO07·D].

**Lookup fence.** Two leads with the same phone can both miss the lookup and both create. A `CONTACT_CREATE` may go
from `PREPARED` to `SENT` only if, in that same transaction, no other operation in its `dedupe_scope` is `SENT`,
`ACKNOWLEDGED` or `UNKNOWN`, or became `CONFIRMED` after this operation's lookup started:
```sql
UPDATE ghl_operations SET state = 'SENT', attempt_no = attempt_no + 1, executor_id = $2,
       sent_lease_until = now() + interval '90 seconds', updated_at = now()
 WHERE ghl_op_id = $1 AND state = 'PREPARED'
   AND NOT EXISTS (SELECT 1 FROM ghl_operations o
                    WHERE o.dedupe_scope = $3 AND o.ghl_op_id <> $1
                      AND (o.state IN ('SENT', 'ACKNOWLEDGED', 'UNKNOWN')
                           OR (o.state = 'CONFIRMED' AND o.updated_at >= $4)))   -- $4 = this lookup's start
RETURNING attempt_no;
```
`$4` is the database's `now()` taken when this lookup started. No row returned → run the lookup again, starting at
§5.3 step 1a. If the other create was confirmed, its `ghl_contacts` row (written in the confirming transaction) now
matches locally, whatever GHL's E-06 shows. Otherwise the operation waits. Two fences racing in parallel cannot both
pass: the second hits `ghl_ops_one_sent_per_scope` (§16.1) and retries the lookup.

**The fence can wait indefinitely.** While another create in the same scope is `UNKNOWN`, the second lead's
`CONTACT_CREATE` stays `PREPARED` with `failure_reason = 'FENCE_WAIT:<blocking ghl_op_id>'`. Nothing else is
safe: the unknown create may have made the very contact the second lead should link to. The blocking operation's
`GHL_OPERATION_UNKNOWN` exception (§18.2) lists the waiting leads, so the operator who resolves it knows a second
buyer thread is waiting. Resolving it releases the fence.

---

## 7. Opportunity and pipeline management

### 7.1 Ownership
The operator creates the pipeline and its stages in the GHL UI. We read them with E-14 (`locationId` required; returns
`pipelines[]` with `id`, `name`, `stages` and display fields [OP13·D]) and never write them: the pipeline endpoints use
separate `pipelines.*` scopes we do not request [OP04·D], deleting a pipeline deletes all its opportunities
irreversibly, and an update replaces the whole stages array [OP05·D]. No response schema defines a stage object
[OP14·D]; stages are handled through the stages array and stage ids appear as UUID strings [OP15·D]. Our parser reads
only `id` and `name` from each stage and refuses a binding whose stage ids it cannot read (E12).

### 7.2 Stage map (default proposal, GD6)
| Dreidas event (master §2.5) | `stage_map` key | Suggested GHL stage name |
|---|---|---|
| Lead linked to a GHL contact (§5) | `NEW` | New Marketplace lead |
| Conversation reaches `ENGAGED` | `ENGAGED` | Engaged |
| Appointment `BOOKED` after verification (§12) | `BOOKED` | Test drive booked |
| Appointment cancelled through the conversation (master: `BOOKED` → `ENGAGED`) | `ENGAGED` | (back) |
| Staff mark the appointment kept (later feature) | `SHOWED` | Showed |
| `VEHICLE_UNAVAILABLE`, lead `CLOSED` | none | note only (GD12) |

### 7.3 Rules
1. **One opportunity per GHL contact per pipeline, shared by that contact's leads**, key
   `ghl_opp:<ghl_location_id>:<ghl_contact_id>:<pipeline_id>` (§17). The documented default forces this: "Unless the
   location allows duplicate opportunities (`allowDuplicateOpportunity`), a contact can have only one opportunity per
   pipeline", and "Creating a second opportunity for the same contact in the same pipeline returns 400 with
   `code: OPPORTUNITY_NO_DUPLICATE` and the existing opportunity id in `meta.existingId`" [OP34·D]. Several leads can
   map to one contact (§5.6: one buyer, two vehicles, same phone). So a per-lead opportunity would get that 400 for the
   second lead. v1 therefore links the second lead to the first lead's opportunity (`ghl_lead_opportunities`, §7.4).
   This works whether the location's "Allow Multiple Opportunities per Contact" setting [OP33·D] is on or off, so
   `opp_dup_setting` (§3.2) is recorded but does not change v1. A per-vehicle opportunity is an owner option
   for later (GD17). `contactId` is optional on create ("Optional: an opportunity can be created without a contact."
   [OP16·D]), but we always send it. The opportunity exists to show the buyer in the dealer's pipeline, so
   `OPPORTUNITY_CREATE` waits for a `CONFIRMED` contact by our choice. The API does not require it.
2. **Search before create.** E-15 `GET /opportunities/search?locationId=…&contactId=…&pipelineId=…` with v3 camelCase
   parameters [OP06·D] [OP35·LIVE] (live GHL answers snake_case names with 422, 2026-11-13; `limit` up to 100,
   default 20 [OP07·D]). An item whose lead-id custom field holds one of our lead ids for this location → link it
   (`origin = EXISTING_OURS`). Any other open item → link it as
   `EXISTING_FOREIGN` with `managed = false`. Staff or a dealer workflow made it, and we only add notes to it (G3).
   Either way, no create. Whenever we link an existing opportunity, here or on the rule 3 duplicate path, `managed`
   is `true` only when it is ours and its status is `open`. A won, lost or abandoned opportunity is linked with
   `managed = false` and never moved, exactly as rule 4 would decide on its first read. Upsert is not used: it
   requires `followers`, `isRemoveAllFollowers` and `followersActionType`, has no `contactId`, `customFields` or
   `source`, and its matching is undocumented [OP21·D]; the research recommends search then create or update by id
   [OP22·I].
3. **Create** (E-17) with `pipelineId`, `locationId`, `name`, `status: "open"` (the four required fields [OP16·D]),
   plus `contactId`, `pipelineStageId`, `monetaryValue` and `customFields`. `monetaryValue` is a number in create and
   update (vehicle `price_cents / 100`); the upsert DTO types it as object, one more reason not to use upsert [OP18·D].
   `customFields` items use `fieldValue`: on v3, "`field_value` is the 2021-07-28 name and is ignored in v3" [OP23·D].
   It is ignored, not rejected, so a v2-style payload would lose our attribution silently. A contract test (T-G31)
   asserts that every v3 builder emits `fieldValue` and never `field_value`. `name` is `<year make model trim> · <buyer
   first name>`. The page documents no length limit [OP16·D], so we cut at 100 characters, and E12 checks a long name.
   The 201 response holds `opportunity` ("The created or retrieved opportunity object"), with the id at
   `opportunity.id`, and the opportunity nests the contact [OP17·D].
   **400 `OPPORTUNITY_NO_DUPLICATE`** (a race with a workflow or staff, or a missed search): GHL refused the create
   (that nothing was created is inferred from the documented 400) and named the existing opportunity. The operation goes to `ACKNOWLEDGED` with `external_id = meta.existingId` (§18.1).
   The E-16 read-back then checks `contactId`, `pipelineId` and `locationId` and links the lead as in rule 2
   (`EXISTING_OURS` or `EXISTING_FOREIGN`), with `managed = false` when the opportunity is not `open`. The page does
   not say whether a won, lost or abandoned opportunity blocks a create, so this path may link a closed one (E14). It
   is never a plain rejection. The page describes `code` and `meta.existingId` only in the endpoint text, while its
   `BadRequestDTO` schema lists only `statusCode` and `message` [OP34·D]. **Duplicate test** (provisional, pinned by
   E14 from the live body): a 400 is this case when its `code` equals `OPPORTUNITY_NO_DUPLICATE`, or its `message` (a
   string, or any element of a string array) contains the literal `OPPORTUNITY_NO_DUPLICATE` (config
   `ghlOppDuplicateMatch`). Such a 400 without `meta.existingId` goes to `ACKNOWLEDGED` without an id, and the verify
   step finds the opportunity with E-15 by `contactId` and `pipelineId`, with `status=all` (a search filter value
   [OP10·D] [OP11·I]). Any other 400 is a plain `REJECTED` with an exception that carries GHL's message strings, so a
   live body that words the duplicate differently is seen and can widen the match.
4. **Stage moves** (E-18 `PUT /opportunities/{id}` with `pipelineStageId`; no body field is required [OP20·D]). First
   read the opportunity (E-16). If its stage is not the one we last set, or its status is not `open`, or its pipeline
   changed, staff took it over: set `managed = false` and never move it again (D12: GHL is operator-controlled).
   Stages only move forward in the order NEW, ENGAGED, BOOKED, SHOWED. A shared opportunity's target is the furthest
   stage any of its leads has reached. The one backward move is BOOKED to ENGAGED, and only when our own booking is
   cancelled and no other lead of that opportunity has a `BOOKED` appointment.
5. **Status.** v1 never writes `won`, `lost` or `abandoned` (GD12). The enum also lists `all` [OP10·D], which is a
   search filter value, not a stored status [OP11·I]. `PUT /opportunities/{id}/status` (with optional `lostReasonId`
   [OP12·D]) is not called.
6. **Value and attribution.** The opportunity's attribution fields (§8.2) and `monetaryValue` describe the lead that
   created it (`first_lead_id`). A later lead of the same contact adds a `CONTACT_NOTE` naming its vehicle and
   listing, and changes no field. When the first lead's vehicle price changes (`vehicles.version` + 1) while the
   opportunity is open and managed: `OPPORTUNITY_VALUE` with key `ghl_opp_value:<opp_row_id>:v<version>`.
7. **Owner.** `assignedTo` (a user id [OP19·D]) is not set by us in v1; round robin and staff own assignment (GD8).
8. A dealer workflow that creates opportunities on contact create (its toggle dedupes by contact id [OP29·D]) could
   take the contact's one slot in our pipeline first. Onboarding makes such workflows skip contacts tagged
   `meta-lister`. If one still wins, rule 2 or the rule 3 `OPPORTUNITY_NO_DUPLICATE` path links it as
   `EXISTING_FOREIGN`. The duplicate behaviour itself is documented [OP34·D]. E14 checks the live 400 body and
   whether a closed opportunity also blocks a create.

### 7.4 Table
```sql
CREATE TABLE ghl_opportunities (
  opp_row_id          text PRIMARY KEY,                -- gor_<id>
  tenant_id           text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id       text NOT NULL,
  link_id             text NOT NULL,
  ghl_location_id     text NOT NULL,
  ghl_opportunity_id  text NOT NULL,
  ghl_contact_id      text NOT NULL,
  pipeline_id         text NOT NULL,
  origin              text NOT NULL CHECK (origin IN ('CREATED', 'EXISTING_OURS', 'EXISTING_FOREIGN', 'OPERATOR')),
  first_lead_id       text NOT NULL,                   -- whose vehicle fills the attribution fields
  last_set_stage_key  text CHECK (last_set_stage_key IN ('NEW', 'ENGAGED', 'BOOKED', 'SHOWED')),  -- NULL: never moved by us
  last_set_stage_id   text,
  managed             boolean NOT NULL DEFAULT true,   -- false once staff changed stage, status or pipeline, or linked closed
  vehicle_id          text,
  listing_id          text,
  vehicle_version     integer,
  verified_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (link_id, dealership_id, ghl_location_id) REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id),
  FOREIGN KEY (first_lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  FOREIGN KEY (vehicle_id, dealership_id) REFERENCES vehicles(vehicle_id, dealership_id),
  FOREIGN KEY (listing_id, dealership_id) REFERENCES listings(listing_id, dealership_id),
  UNIQUE (opp_row_id, dealership_id),                        -- target of ghl_lead_opportunities' pair key
  UNIQUE (ghl_location_id, ghl_opportunity_id),
  UNIQUE (ghl_location_id, ghl_contact_id, pipeline_id),     -- §7.3 rule 1
  CHECK (origin <> 'EXISTING_FOREIGN' OR NOT managed)
);
-- Which opportunity each lead counts toward. Many leads to one opportunity; one lead to at most one.
CREATE TABLE ghl_lead_opportunities (
  lead_id        text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL,
  opp_row_id     text NOT NULL,
  linked_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  FOREIGN KEY (opp_row_id, dealership_id) REFERENCES ghl_opportunities(opp_row_id, dealership_id)
);
CREATE INDEX ghl_lead_opps_by_opp ON ghl_lead_opportunities(opp_row_id);
```
`OpportunityGateway.ensureOpportunity(leadId)` is idempotent and re-run by the lead's sync loop until the lead has a
`ghl_lead_opportunities` row. For a second lead of the same contact, `prepare()` hits the existing key and returns
the existing operation ("return existing", §17.2). Once that operation is `CONFIRMED`, the next run inserts the
lead's link row.

---

## 8. Vehicle and listing attribution

### 8.1 Facts that shape the design
Responses include `source`, but no create, update or upsert body accepts it [OP26·D]; a workflow action can set it
[OP29·D], and the Lead Source Report groups by it, showing N/A when empty [OP30·D]. There are no attribution or UTM
fields, only a `campaignId` filter [OP28·D]; `isAttribute`, `internalSource` and similar response fields are
undocumented inside [OP27·D]. Opportunity custom fields are their own object [OP25·D], listed with
`GET /locations/{locationId}/customFields?model=opportunity` [OP24·D] [CO25·D]. So attribution goes into
**operator-created custom fields**, as the research recommends [OP32·I]. An undocumented `source` on create is tested
in E13 and sent only if it works and the owner wants the Lead Source Report filled (GD6).

### 8.2 Fields (the operator creates them at onboarding; we store their ids)
| Field (proposed name) | Object | Data type [CO25·D] | Value | Our source |
|---|---|---|---|---|
| Meta Lister lead ref | contact | TEXT | `lead_id` (also the contact marker, §5.3) | `leads.lead_id` |
| Meta Lister lead id | opportunity | TEXT | `first_lead_id`, the lead that created the opportunity (the opportunity marker, §7.3 rule 6) | `leads.lead_id` |
| Meta Lister VIN | opportunity | TEXT | VIN | `vehicles.vin` |
| Meta Lister stock number | opportunity | TEXT | stock number | `vehicles.stock_number` |
| Meta Lister vehicle | opportunity | TEXT | e.g. "2019 Honda Accord EX" | `listingTitle()` (REPO `vehicles.ts`) |
| Meta Lister listing URL | opportunity | TEXT (the URL type is Labs-only [CO25·D]) | listing URL | `listings.external_url` |
| Meta Lister channel | opportunity | SINGLE_OPTIONS | `facebook_marketplace_organic` or `testmarket` | `accounts.platform` |
| Meta Lister salesperson | opportunity | TEXT | account display name | `accounts.display_name` |
GHL generates a `fieldKey` such as `contact.pincode` [CO25·D]; how the key is derived from the name is not in the
research, so the binding stores field **ids** confirmed by the operator, never keys.

### 8.3 Integrity rules
- Values come only from rows we recorded: `leads.listing_id` and `leads.vehicle_id` are set by inbox ingest from the
  listing's external id (REPO `inbox.ts`). A lead in `NEEDS_REVIEW` gets the channel field only.
- `vehicle_version` is stored with the opportunity; a price change follows §7.3 rule 6.
- When the vehicle is marked `SOLD` or the listing retired, we add a note ("vehicle marked sold in inventory at …")
  and change no status (GD12).
- The chain lead → contact → opportunity → appointment, with each `ghl_operations` row and its audit events, is the
  evidence O04 may later use. This spec does not decide what is billable.

---

## 9. Calendar availability

### 9.1 Binding
One test-drive calendar per dealership (`ghl_dealership_config.calendar_id`), picked from E-19 (`GET /calendars`,
`locationId` required, `groupId` and `showDrafted` optional [CA01·D]). `calendarType` is one of `round_robin`,
`event`, `class_booking`, `collective`, `service_booking`, `personal` [CA02·D]. v1 accepts `event`, `personal` and
`round_robin` only; class, collective and service calendars have seat and multi-host rules (they require team members,
and a personal calendar has exactly one [CA03·D]) that the booking flow does not model. Round-robin distribution
follows the calendar's `eventType` (optimize for availability or equal distribution [CA04·D]); GHL picks the person.

### 9.2 Request
`GET /calendars/{calendarId}/free-slots` (scope `calendars.readonly`, Sub-Account token, OAuth or PIT [CA05·D]):
| Parameter | Value | Evidence |
|---|---|---|
| `startDate` | epoch ms of max(now, now + `min_lead_minutes`) | numbers in epoch ms, required [CA06·D] |
| `endDate` | epoch ms of the start of the day after the window (default window 7 days) | exclusive; to include a whole day, end at the next day's start; at most 31 days [CA06·D] |
| `timezone` | `dealerships.timezone`, always sent | sets the zone of the returned slots [CA07·D]; the default when omitted is undocumented → E15 |
| `duration` | only when `slot_duration_min` is one of the calendar's active duration options; otherwise omitted | must match an active `durationOptions` value, defaults to the calendar's [CA08·D] |
| `userId` / `userIds` | only for per-salesperson calendars (GD8) | optional filters [CA08·D] |

### 9.3 Response handling
The 200 body is a map keyed by `YYYY-MM-DD`; each date holds a required `slots` array of ISO 8601 strings with a UTC
offset, and dates without free slots are left out [CA09·D]. Parsing:
1. Keep only keys matching `^\d{4}-\d{2}-\d{2}$` (unknown extra keys are ignored, not an error).
2. Each slot must parse as `z.string().datetime({ offset: true })`; one bad slot rejects the whole response.
3. Apply the offset check of §10 rule T3.
4. `end = start + slot_duration_min` (§10 rule T5). The response gives starts only.
5. `slot_id = "g" + base32(sha256(calendar_id | start as UTC ISO | duration)).slice(0, 11)`: 12 characters, stable for
   the same slot across reads, within master §2.6's 16-character limit.

### 9.4 Local filtering before slots reach the lead engine
1. Drop slots overlapping any of this dealership's `appointments` in `BOOKING`, `UNKNOWN` or `BOOKED` (an in-flight
   booking may not be visible in GHL yet).
2. Drop slots earlier than now + `min_lead_minutes`; GHL's own minimum notice (`allowBookingAfter`) also applies on
   the server [CA27·D].
3. Return at most 20 slots across the window; master §2.5 offers at most 3.
4. Cache per (calendar, window) for 60 seconds. `BOOK` always re-reads (§11 step 3).
Rule 1 is conservative: on a calendar that takes several bookings per slot it hides spare capacity; E16 decides
whether to relax it.

### 9.5 What free slots account for
The help center documents, for the UI: conflict calendars block only events marked BUSY [CA32·D]; pending and
confirmed appointments hold a slot, completed, no-show, cancelled and invalid free it [CA33·D]; blocked time affects
only new bookings [CA35·D]. The free-slots page does not say any of this applies to the API, and the OpenAPI file has
a `lookBusyConfig` the free-slots page does not mention [CA39·D]. E16 checks each case in the sandbox. Look-busy, if
enabled, can only hide free slots, which costs offers but never creates a double booking.

### 9.6 Failure
GHL unreachable, breaker open (§18), credential not usable or link paused → `ProviderUnavailableError`. The lead
engine must not propose times without a provider answer; what it says instead is its own rule (out of scope here).

---

## 10. Timezone handling

| Source | Value | Use |
|---|---|---|
| `dealerships.timezone` (REPO `0001_init.ts`, default `America/Chicago`) | IANA name | the zone of every request and every buyer-facing time |
| GHL `location.timezone` from E-04 | a string, example `America/Chicago`, no description on the page [CA30·D] | consistency check only |
| GHL calendar | has no timezone field; Schedules carry an IANA timezone [CA28·D] | not used: we never write schedules |
| free-slots `timezone` parameter [CA07·D] | IANA name | always `dealerships.timezone` |
| Slot and appointment times | ISO 8601 with offset [CA09·D] [CA13·D] | parsed exactly, offset kept |
| Event list `startTime` / `endTime` | epoch ms [CA23·D] | reconciliation windows |

Rules:
- **T1** Instants are stored as `timestamptz`. No local wall-clock time is ever stored without its zone.
- **T2** `timezone` is always sent on free slots.
- **T3** For each returned slot, its offset must equal the offset of `dealerships.timezone` at that instant
  (`Intl.DateTimeFormat` with `timeZone` and `timeZoneName: 'longOffset'`). A mismatch means GHL did not apply our zone:
  the whole response is rejected and `GHL_TIMEZONE_MISMATCH` opens.
- **T4** At mapping and in the daily drift check, `dealerships.timezone` must equal `location.timezone`. A mismatch
  pauses booking for that link (contact and opportunity sync continue) until the operator fixes one side: staff read
  the GHL calendar in the location's zone while buyers get times in the dealership's zone, so a mismatch means wrong
  appointment times. Onboarding also turns on "Disable Contact Timezone" in the location's Business Profile, so GHL's
  own booking surfaces use the location zone [CA31·D].
- **T5** `startTime` is sent as the exact string GHL returned. `endTime` is the start instant plus the duration in
  elapsed minutes, formatted in the dealership zone with that instant's own offset (correct across a DST change).
- **T6** This layer returns `{ start, end, timezone, display }`, `display` being dealership local time with the zone
  abbreviation, e.g. "Thursday, November 12 at 10:00 AM CST" (GD16). The wording of the buyer message is the lead
  engine's.
- **T7** `dealerships.timezone` is validated against `Intl.supportedValuesOf('timeZone')` when it is written.
- **T8** The OpenAPI pattern for schedule timezones, `^[A-Za-z_]+/[A-Za-z_]+$`, would reject three-part zones such as
  `America/Indiana/Indianapolis` if enforced [CA29·I]. We send no schedules, so it does not bind us, but the location
  zone comparison is a plain string compare and is tested with a three-part zone.
- **T9** Tests (T-G25): America/Chicago across 2026-11-01 (fall back) and 2027-03-14 (spring forward), a slot whose
  end crosses the change, and America/Indiana/Indianapolis.

---

## 11. Appointment creation

### 11.1 Preconditions, checked in one transaction before `PREPARED`
- Link `ACTIVE`, config `verified_at` within 24 hours, credential `ACTIVE` or `REFRESH_UNKNOWN` with a usable access
  token, breaker closed.
- `ghl_contacts` row `ACTIVE` for the lead (§5).
- The master `appointments` row is `BOOKING` with `operation_key = book:<lead_id>:<slot_id>`, and the slot came from
  an availability read at most 60 seconds old.

### 11.2 Request (E-22)
`POST /calendars/events/appointments`, scope `calendars/events.write`, Sub-Account token. Required: `calendarId`,
`locationId`, `contactId`, `startTime`; optional: `endTime`, `title`, `meetingLocationType` (custom, zoom, gmeet,
phone, address, ms_teams, google), `meetingLocationId`, `overrideLocationConfig`, `appointmentStatus`,
`assignedUserId`, `description`, `address`, `ignoreDateRange`, `toNotify`, `ignoreFreeSlotValidation`, `rrule` [CA11·D].
```json
{
  "calendarId": "<ghl_dealership_config.calendar_id>",
  "locationId": "<ghl_location_links.ghl_location_id>",
  "contactId": "<ghl_contacts.ghl_contact_id>",
  "startTime": "2026-11-12T10:00:00-06:00",
  "endTime": "2026-11-12T10:30:00-06:00",
  "title": "Test drive: 2019 Honda Accord EX · Sam [ML-7Q4K2D]",
  "appointmentStatus": "confirmed",
  "address": "<ghl_dealership_config.address_text>",
  "description": "Booked by Meta Lister from a Marketplace conversation. Ref ML-7Q4K2D.",
  "toNotify": false
}
```
- `appointmentStatus`: `confirmed` or `new` per GD14. The marketplace page lists eight values (new, confirmed,
  cancelled, showed, noshow, invalid, completed, active), the OpenAPI file six [CA14·D].
- `toNotify` from config (GD7). GHL's default is `true`, which lets the location's automations run; `false` stops
  them [CA18·D]. Our config default is `false` until GD7 is answered. Whether `false` also suppresses the appointment
  webhooks is not documented (E21).
- **Never sent:** `ignoreFreeSlotValidation` (it skips slot validation, the API's double-booking guard [CA16·D]
  [CA17·I]), `ignoreDateRange` (skips minimum notice and booking window [CA15·D]), `rrule` (applied only with
  `ignoreFreeSlotValidation` [CA19·D]), `overrideLocationConfig`.
- `assignedUserId`: only for `personal` or `event` calendars under GD8; round robin assigns on its own.
- **Address without `meetingLocationType`.** The create page says "If `address` is provided in the request body, the
  `meetingLocationType` defaults to **custom**." [CA40·D]. So we send `address` alone and let GHL apply its
  documented default. Sending `meetingLocationType: address` as well would set a type whose interaction with that
  default is not documented. E30 reads the event back and records the stored address and type, and whether the
  location's own `address` type would serve staff better.
- **Marker:** `ML-` + the first 6 base32 characters of sha256(`operation_key`). It is the same for every attempt of
  the operation, so a read can match any attempt, and it goes into both title and description (GD10).

### 11.3 Execution
| Step | What happens | State after |
|---|---|---|
| 1 | Transaction: the slot-hold check (below). If it passes: `ghl_operations` row `APPOINTMENT_CREATE`, `operation_key` = the appointment's key, payload and hash, `dedupe_scope = cal:<calendar_id>`, marker. Commit. If another booking holds the slot, nothing is inserted and `book()` throws `SlotTakenError` (nothing was sent): appointment `FAILED`, master `BOOKING_RESULT` slot taken → `SCHEDULING`. | `PREPARED`, or no row |
| 2 | Reconcile-first read: E-21 `GET /calendars/events?locationId=…&calendarId=…&startTime=<start − 1 h, ms>&endTime=<end + 1 h, ms>` (locationId, start, end and one of userId, calendarId or groupId are required [CA23·D]). A match under §12 rule M → `CONFIRMED` (`already_done`), no POST. This comes first because an earlier attempt's own booking would make the slot look taken in step 3. | `PREPARED` or `CONFIRMED` |
| 3 | Re-read GHL's free slots for that day (§9.2–§9.3, without §9.4's local filter). Slot gone → `REJECTED` (`SLOT_GONE`) without sending; appointment `FAILED`; master `BOOKING_RESULT` slot taken → `SCHEDULING`. | `PREPARED` or `REJECTED` |
| 3a | Outside any transaction: resolve the location token (refreshing if needed, §4.3), then `RateLimiter.acquire` at P0 (§15). Both may wait, and neither touches the ledger, so a slow refresh or a limiter wait can never run down the step-4 lease. Failure → stays `PREPARED` (§16.3 last paragraph). | `PREPARED` |
| 4 | Transaction: the slot-hold check again, then `PREPARED` → `SENT`, `attempt_no + 1`, `sent_lease_until = now() + 90 s`. The unique index allows one `SENT` per calendar (§16). A held slot → `REJECTED` (`SLOT_HELD`) without sending; appointment `FAILED`; master `BOOKING_RESULT` slot taken → `SCHEDULING`. Commit. The POST starts right after this commit. | `SENT` or `REJECTED` |
| 5 | POST with `Version: v3`, connect timeout 5 s, response timeout 20 s, no automatic retry. | `SENT` |
| 6 | Classify (§18, §13). A 2xx whose body has a string `id` → `external_id` → `ACKNOWLEDGED`. The page documents only "200 Successful response" [CA12·D]. Its response schema lists the event's fields at the top level and marks `id` required (a string, example `0TkCdp9PfvLeWKYRRvIz`), together with `calendarId`, `locationId`, `contactId`, `dateAdded` and `dateUpdated` [CA12·D]. A 2xx without a parseable `id` is `UNKNOWN` (§18.1), and E18 confirms the live shape. | `ACKNOWLEDGED`, `REJECTED`, `PREPARED` or `UNKNOWN` |
| 7 | Verify (§12 V1): E-23 by id, at most 5 reads with backoff (`readBackDelaysMs` 0.5, 1, 2, 4 s, well inside the 30 s settle window; task ghl-8). Still unreadable or not found after the fifth read: the booking stays `UNKNOWN` (the operation `ACKNOWLEDGED`, nothing is sent again) and reconciliation (§16.4) and the booking sweep resolve it by reads only. | `CONFIRMED`, `DIVERGED` or `UNKNOWN` |
| 8 | Transaction: appointment `BOOKED` with `external_appointment_id` and `verified_at`; master `BOOKING_RESULT` booked; enqueue `OPPORTUNITY_STAGE` BOOKED; audit. | done |

**Slot-hold check.** Another appointment of this dealership (one calendar per dealership, §9.1) holds the slot when
its interval overlaps ours and it is `BOOKED` or `UNKNOWN`, or it is `BOOKING` and older than ours (`created_at`, then
`appointment_id`). This is §9.4 rule 1 applied at send time. The calendar scope index serializes only `SENT` creates,
so without the check another lead's `UNKNOWN` create for the same slot would be hidden only from offers (§9.4), while
step 3 deliberately reads GHL without that filter, and the defence would rest on GHL's server-side validation alone.
The older-first rule lets exactly one of two simultaneous picks proceed. Running the check again in step 4 covers an
appointment row committed after step 1 ran. Together with the scope index, which holds a second create until the
first has left `SENT`, a slot never gets a second create while the first one's outcome is `BOOKED` or `UNKNOWN`. Like
§9.4 rule 1 it hides spare capacity on a calendar that takes several bookings per slot (E16).

After step 8 the lead engine sends the confirmation through `SEND_REPLY` (date, time, dealership address; no calendar
link, D12). An appointment is never announced to the buyer before step 7 succeeds. Steps 2, 3 and 6 follow the
research's race-safe flow: free slots with an explicit zone, create with server validation on, and an unknown outcome
reconciled through the event list before anything else [CA38·I]. Every attempt, including one after a 429 or a 401
returned the operation to `PREPARED`, starts again at step 2 (§16.4).

### 11.4 Reschedule and cancel
`PUT /calendars/events/appointments/{eventId}` changes an appointment, and there is no separate reschedule endpoint
[CA20·D]. v1 keeps master §2.5's model: a reschedule is a cancel followed by a new booking with its own key. Cancel is
`CalendarProvider.cancel(dealershipId, externalAppointmentId)` (§1.5 M5). It resolves the appointment row by
(`dealership_id`, `provider = 'ghl'`, `external_appointment_id`), never by the GHL id alone (X5). It takes the
location and the credential from that dealership's `ACTIVE` link (X3). It then runs
`APPOINTMENT_CANCEL` (key `ghl_appt_cancel:<appointment_id>`), a `PUT` with `{ "appointmentStatus": "cancelled" }`,
then a read of `appointmentStatus` (E-23). `DELETE /calendars/events/{eventId}` (201 `{succeeded}` [CA22·D]) is not
used: a cancelled appointment stays on record and frees the slot per the help center [CA33·D] (E22 checks the API).

---

## 12. Appointment verification

### 12.1 Match rule M
An event read from E-23 (`GET /calendars/events/appointments/{eventId}`; live GHL answers `{appointment: {...},
traceId}` [CA41·LIVE], not the documented `event` wrapper [CA21·D], which the parser no longer accepts; the status is
`appointmentStatus`, never GHL's misspelled duplicate `appoinmentStatus`; times are ISO 8601 with the location's
offset) or from the E-21 list (`{events: [...], traceId}`, the same fields [CA23·D] [CA42·LIVE]) matches our operation when the following hold. The required fields of both schemas include `id`, `title`,
`calendarId`, `contactId`, `startTime`, `endTime` and `appointmentStatus`, and both list `description` as optional
[CA21·D] [CA23·D]. Both
type `startTime` and `endTime` as `object` while their examples are strings, so the parser accepts an ISO 8601 string
or epoch milliseconds and compares instants. Any other shape is a parse failure, not a non-match.
1. its calendar id equals `calendar_id`, and its contact id equals our `ghl_contact_id`;
2. the instants of its start and end equal ours (compared as instants, not strings);
3. `deleted` is not true and `appointmentStatus` is not `cancelled` or `invalid` (an unknown status string is
   accepted and logged, because the two sources list different values [CA14·D]);
4. the marker appears in the title. Both reads document `title` as returned and required, so the marker is expected
   to come back. E18 confirms that the title is returned as we sent it. If the title lacks the marker (for example,
   staff renamed the event), rules 1–3 alone count and are recorded as `match_basis = NATURAL_KEY`: the same contact
   on the same calendar at the same start is the buyer's appointment whoever made it.

### 12.2 When we verify
| ID | When | Read | On difference |
|---|---|---|---|
| V1 | Right after create, before telling the buyer | E-23 by id, else E-21 window | `DIVERGED` (exists, but time, calendar or contact differ) → exception `GHL_APPOINTMENT_DIVERGED`, lead `NEEDS_HUMAN` (master), nothing is cancelled automatically |
| V2 | 24 h and 2 h before the start | E-23 | `rescheduledAt` present, status `cancelled`/`noshow`, `deleted` → update the row, set `changed_externally`, emit lead event `APPOINTMENT_CHANGED` (M6) |
| V3 | On an `AppointmentUpdate` or `AppointmentDelete` webhook for our event id (pages not read by the research [CA37·D]) | E-23 now | same as V2; the payload itself is never trusted (G4) |
| V4 | 2 h after the start | E-23 | record the final status (`showed`, `noshow`, `completed`) as evidence for O04; nothing is billed here |
How the status values map to "slot held" or "slot freed" is documented for the UI [CA33·D]; that the API's `active` and
`completed` are the help article's Active and Completed is inferred [CA34·I] → E20.

### 12.3 Columns added to master's `appointments` table
```sql
ALTER TABLE appointments
  ADD COLUMN ghl_calendar_id     text,
  ADD COLUMN ghl_contact_id      text,
  ADD COLUMN marker              text,
  ADD COLUMN match_basis         text CHECK (match_basis IN ('MARKER', 'NATURAL_KEY', 'OPERATOR')),
  ADD COLUMN external_status     text,          -- last appointmentStatus read from GHL, unknown values kept verbatim
  ADD COLUMN external_starts_at  timestamptz,
  ADD COLUMN external_ends_at    timestamptz,
  ADD COLUMN verified_at         timestamptz,
  ADD COLUMN last_checked_at     timestamptz,
  ADD COLUMN changed_externally  boolean NOT NULL DEFAULT false;
CREATE INDEX appointments_ghl_recheck ON appointments(starts_at) WHERE provider = 'ghl' AND state = 'BOOKED';
```

---

## 13. Booking conflicts

| Conflict | Where it comes from | Defence |
|---|---|---|
| Slot taken between offer and `BOOK` | another buyer, staff, another app | re-read free slots right before sending (§11 step 3); server-side slot validation stays on, because we never set `ignoreFreeSlotValidation` [CA16·D] [CA17·I] |
| GHL refuses the create | status codes and bodies undocumented: the create page documents only 200 [CA12·D], so 400, 403, 404 and 422 are all undocumented there | The refusal classes of §18.1 (400, 403, 404, 422) take this path, and each first runs the §11 step-2 window read. Our event present → `CONFIRMED`, with an audit noting the status GHL answered. **400 or 422, event absent:** a fresh free-slots read. Slot gone → `REJECTED` (`SLOT_TAKEN`) → master `SCHEDULING` with new slots. Slot still free → `REJECTED` (`PROVIDER_REJECTED`, GHL's message strings), appointment `FAILED`, master `BOOKING_RESULT` failed (§1.5 M10). **403 or 404, event absent:** `REJECTED` with `GHL_SCOPE_MISSING` (403) or `GHL_CONFIG_DRIFT` (404) as in §18.1, no free-slots read and no slot inference; appointment `FAILED`, `BOOKING_RESULT` failed (M10), never `SCHEDULING`. Only 400 and 422 can ever mean "slot taken". If the window read itself fails after its retries (§16.4), the operation is `UNKNOWN`. Treating any of these refusals as "nothing applied" is inferred (E17). **Every other outcome goes to `UNKNOWN` at once, with no slot inference**: 5xx, 409, any other undocumented status, a timeout after connect, a reset or an unparseable 2xx. After such an answer, a missing slot may be the slot our own booking took, and event reads have no documented consistency (§1.5 M4). Re-offering would risk a second appointment. 401 and 429 return to `PREPARED` (§16.4). |
| Two Dreidas leads pick the same slot at once | our own concurrency | one `SENT` create per calendar (`ghl_ops_one_sent_per_scope`, §16); the slot-hold check at §11.3 steps 1 and 4 (another lead's overlapping `BOOKED`, `UNKNOWN` or older `BOOKING` appointment → slot taken, nothing sent); §9.4 rule 1 hides in-flight slots from offers |
| The same lead books twice | the engine decides again | master `appointments_one_open_per_lead` and the unique operation key |
| Our booking is `UNKNOWN` | timeout, crash, 5xx | the slot is hidden from offers until resolved (§9.4); lead `NEEDS_HUMAN` with `BOOKING_UNKNOWN` (master §2.5, §7.5) |
| Staff book, block or change time in GHL | operator | GHL validation for new bookings; blocked time does not delete existing appointments [CA35·D]; V2/V3 catch changes to ours |
| External calendars (Google and others) | conflict calendars block only BUSY events, documented for the UI [CA32·D] | E16 |
| Calendar rules: capacity per slot and per day (`appoinmentPerSlot`, two daily-limit fields of unclear precedence [CA26·D]), notice and window (`allowBookingAfter`, `allowBookingFor` [CA27·D]) | calendar settings | trust the server, never write settings, never `ignoreDateRange` [CA15·D] or `rrule` [CA19·D]; plus our `min_lead_minutes` |
| A cancelled slot reopening; block slots (whose `calendarId` rule contradicts itself [CA24·D]) | UI-documented [CA33·D]; operator tooling | re-read instead of assuming (E22); block slots never written, `GET /calendars/blocked-slots` [CA25·D] only in E16 |

---

## 14. Webhooks and event processing

### 14.1 Preconditions
Webhooks are configured on a Marketplace app (mode B); the URL and the subscribed events can be changed at any time,
even on a live app [AU28·D] [WH20·D]. They need an HTTPS endpoint GHL can reach. The pilot cloud runs on cloudhost on
the owner's network (D20), which GHL cannot reach, so **webhooks are off in the pilot** and the polling sweeps of §12
and §15 carry everything (G4). Turning them on needs a hosted cloud (GD9). HighLevel recommends webhooks over polling
[WH26·D]; for us they only shorten the time to notice a change.

### 14.2 Subscriptions (v1)
| Event | Why | Scope |
|---|---|---|
| `INSTALL`, `UNINSTALL` | install lifecycle | App Install is subscribed by default once a URL is set [AU33·D]; a scope for install events is not documented |
| `AppointmentCreate`, `AppointmentUpdate`, `AppointmentDelete` | V3 re-reads of our bookings | pages listed [WH17·D]; Create's payload is documented [CA37·D]; Update and Delete were not read; scope UNVERIFIED (E25): no scope-table row lists them [AU26·D] |
| `OpportunityStatusUpdate`, `OpportunityStageUpdate`, `OpportunityDelete` (payload fields [OP31·D]) | staff took over (§7.3 rule 4) | `opportunities.readonly`, whose row in the GitHub scope table lists these events [AU26·D] |
| `ContactDelete` | mapped contact gone (§6) | `contacts.readonly`, whose row lists `ContactCreate`, `ContactDelete` and others [AU26·D] |
Not subscribed: `ContactUpdate` (fires only for unnamed "specific fields" [WH18·D]), `InboundMessage` and
`OutboundMessage` (GHL conversations are out of scope), everything else in the event list [WH17·D].

### 14.3 Receive pipeline (`POST /v1/ghl/webhooks`)
1. Accept `application/json` up to 256 KiB, with a per-IP limit; read the **raw bytes** before parsing.
2. **Signature.** GHL sends `X-GHL-Signature` (Ed25519) and the legacy `X-WH-Signature` (RSA-SHA256) and will rely
   only on the first [WH01·D]; the legacy header was due for deprecation on 2026-09-01, yet the live guide still
   documented both on 2026-11-11 [WH02·D]. GHL's order is Ed25519 when present, RSA only during the transition,
   reject on failure [WH03·D]. We verify `X-GHL-Signature` only (`crypto.verify(null, rawBody, publicKey, signature)`),
   with the key copied from the live guide into config with its fingerprint [WH04·D]. The guide's sample decodes the
   header as base64 (`Buffer.from(signature, 'base64')`, and `'base64'` for the legacy RSA header too) [WH32·D]. Its
   prose names no encoding, so base64 is inferred from the documented sample until E23 confirms it on a real
   delivery.
3. **Signed bytes.** Only the Conversation Provider section says to verify the raw body [WH05·D]; the platform sample
   verifies `JSON.stringify(req.body)` [WH06·I]. `GHL_WEBHOOK_SIG_BASIS` is `raw` in production; `probe` (sandbox
   only) also tries the re-serialized body and records which matched, for E23.
4. Missing header or failed check → 401, nothing stored (forgeries are not GHL deliveries, so they do not affect
   GHL's success-rate check).
5. **Dedupe.** GHL's guide says to store webhook ids and process idempotently [WH10·D]; the logs dashboard strongly
   implies the id stays the same across retries [WH11·I] (E24). The per-event schema pages show no `webhookId` [WH14·D]
   [WH31·D], while the dashboard sample has `webhookId`, `timestamp`, `appId` and `versionId` at the top level next to
   the entity fields [WH13·I]. `dedupe_key` = top-level `webhookId` when present, else
   `h:` + sha256(type | locationId | entity id | sha256(raw body)). Insert `ON CONFLICT (dedupe_key) DO NOTHING`.
6. **Answer fast.** 200 as soon as the row is committed. GHL retries any non-2xx (3xx and 4xx included), timeouts and
   connection failures up to 12 times with exponential backoff and jitter, stops at the first 2xx, and publishes no
   receiver timeout [WH07·D]; jitter ranges from seconds to minutes, so late duplicates happen [WH08·D]. A database
   failure answers 503 so GHL retries. A processing failure later still got its 200, as GHL advises [WH09·D].
7. **Process asynchronously.** On each 1 s tick, the `GhlRunner` claims up to 20 `RECEIVED` rows whose
   `locked_until` is NULL or past, `FOR UPDATE SKIP LOCKED`, ordered by `received_at`. It routes each row by event
   type first. An `INSTALL` goes straight to an `INSTALL` refresh keyed by its `locationId`, or by its `companyId` for
   an agency-level install, **before any link lookup**: an install of a new location has no link yet, and a
   future-location install may carry no `companyId` [AU32·D]. An agency-level `UNINSTALL` (only `companyId` [AU34·D])
   is routed through the live Company credential of that company. Every other row, a location-level `UNINSTALL`
   included, is routed by `locationId` through `ghl_location_links` (any state but `UNINSTALLED`) and fills
   `tenant_id` and `dealership_id` from the link only. Unknown location or company → `IGNORED`. Handlers never
   apply payload values, because no ordering is guaranteed [WH15·I] and some payloads have no `dateUpdated`
   [WH31·D]. Instead they insert a coalesced entity refresh into `ghl_entity_refreshes` (§14.6) and mark the
   delivery `DONE`. Routing and enqueueing are database work only, so the claim, the routing, the insert and the
   `DONE` share one transaction (no HTTP inside, G1). A crash rolls the whole step back, and the row is claimed
   again. A failed transaction is followed by a small transaction of its own: `attempts + 1`, `last_error`, and
   `locked_until = now() + 5 s, 30 s, 2 min, 10 min` for attempts 1 to 4. The 5th failure sets `DEAD` and opens
   `GHL_WEBHOOK_DEAD` (warning). A dead delivery loses nothing that matters, because the polling sweeps (§12, §18.5)
   still cover the entity (G4).
7a. **Entity refreshes.** One `PENDING` row per (`scope_key`, `entity_kind`, `entity_id`) is enforced by a partial
   unique index. Enqueueing is `INSERT … ON CONFLICT (scope_key, entity_kind, entity_id) WHERE state = 'PENDING'
   DO UPDATE SET available_at = LEAST(ghl_entity_refreshes.available_at, now()), updated_at = now()`, so a burst of
   deliveries for one entity becomes one read, and a fresh delivery pulls a backed-off `PENDING` row forward instead
   of waiting behind its backoff (up to 2 h). A row being read (`RUNNING`) does not block a new `PENDING` row, so a
   change that lands after a read started still gets its own read. The same runner tick claims `PENDING` rows whose
   `available_at` has passed, `FOR UPDATE SKIP LOCKED`, ordered by `priority` (`INSTALL`/`UNINSTALL` at P1, entity
   reads at P2) and then `available_at`. It sets `RUNNING` with `locked_until = now() + 60 s`, commits, and only then
   reads GHL (G1). Success → `DONE`. A failed read → `attempts + 1` and back to `PENDING` with `available_at` after
   30 s, 2 min, 10 min, 30 min and 2 h. The 6th failure → `DEAD`, again covered by the sweeps. The 5-second sweep
   returns `RUNNING` rows with a past `locked_until` to `PENDING`, because reads are safe to repeat.
   **Superseded rows.** A `RUNNING` row never becomes a second `PENDING` row for its key. On both paths, the failed
   read and the reaper, a `RUNNING` row whose key already has a `PENDING` row is set `DONE` with
   `last_error = 'SUPERSEDED'` instead, because the pending row does the same read. A unique violation on the return
   to `PENDING` (a delivery enqueued in between) is handled the same way. When the reaper finds several expired
   `RUNNING` rows for one key, it returns the newest to `PENDING` and supersedes the others, all in one transaction.
8. **Replay.** No timestamp tolerance or replay window is documented, and no key-rotation policy beyond the RSA to
   Ed25519 change [WH16·I]. We do not reject old timestamps (retries arrive late); dedupe plus "re-read, never trust the
   payload" make a replay harmless.

### 14.4 Handlers
| Event | Action |
|---|---|
| `INSTALL` (fields: type, appId, companyId, locationId, userId, planId, trial, isWhitelabelCompany, whitelabelDetails, companyName; userId and companyId may be absent for future-location installs [AU32·D]) | enqueue an `INSTALL` refresh; it is routed before any link lookup (§14.3 step 7). The refresh runs E-03 (with `restrictToUserLocations=false`, §2.2 step 5) for the delivery's `companyId`, or, when `companyId` is absent, for each live Company credential of the app until one lists the location. Each location the refresh handles (every listed one, or the delivery's own `locationId`) gets a new `PENDING_MAPPING` link if it has no live link; a location with a live link gets `install_generation + 1` and nothing else (the link fence below). A new link's `owner_tenant_id` comes from the Company credential that listed it (X8). A location-level install that no Company credential lists gets `owner_tenant_id` NULL (platform admins only, X8), is shown as "install unconfirmed", and can be used only after a dashboard OAuth connect. Never auto-map. |
| `UNINSTALL` (type, appId, companyId, locationId; location-level carries only locationId, agency-level only companyId [AU34·D]) | enqueue an `UNINSTALL` refresh, and **change nothing from the payload** (G4). The refresh confirms or refutes the uninstall by the rules below. |
| `AppointmentCreate`, `AppointmentUpdate`, `AppointmentDelete` | our event id or marker → `APPOINTMENT` refresh (a V3 read); otherwise ignored |
| `Opportunity*` | ours → `OPPORTUNITY` refresh (an E-16 read). Only that read can set `managed = false`, through §7.3 rule 4's comparison of stage, status and pipeline. The payload's stage or status is never used (G4) |
| `ContactDelete` | ours → `CONTACT` refresh (an E-08 read); 404 → `GONE` (inferred) |

**Confirming an `UNINSTALL`.** GHL retries a delivery up to 12 times with jitter of minutes [WH07·D] [WH08·D], so an
old `UNINSTALL` can arrive after a reinstall. Dedupe misses it when `webhookId` is absent or the body differs, and a
refresh that starts after the reinstall records the new generation, so the fences alone cannot tell a stale delivery
from a real one. Revoking is destructive, so **only an auth failure confirms an uninstall**. A successful call, an
absent `isInstalled` field or an absent `items[]` entry never does.
1. **Fences first.** The refresh records the credential's `generation` (`:g`) and the link's `install_generation`
   (`:ig`) before any read. A token change made by the confirming read itself (its own refresh) moves `:g` to the
   generation that change wrote, so only another writer, such as a reinstall, trips the fence.
2. **Location-level, credential present.** E-04 with the location's own token, refreshed first if due (§4.3). A
   200 means the install is live. On a 401 the credential is refreshed once; a credential already in
   `REAUTH_REQUIRED` counts as a rejected refresh. A refresh that succeeds while E-04 still answers 401 is not a
   confirmation, because GHL has just issued a token: the credential goes `REAUTH_REQUIRED` (§2.5) and an operator
   looks. For a location installed directly, a rejected refresh confirms.
   For a company-minted location, a rejected refresh is followed by an E-02 mint with the Company token: only a
   rejected mint (400, 401 or 403 with a body) confirms, because minting for a location without an install should
   fail (inferred, E05). A successful mint is stored (`generation + 1`, §4.1) and means the install is live.
3. **Location-level, `PENDING_MAPPING` link with no credential yet** (a company install not mapped so far): the
   E-02 mint alone decides, as in step 2. A successful mint is stored as the location's credential (no tenant yet,
   `owner_tenant_id` from the Company credential), and the mapping mint of §2.2 step 6 then updates it in place
   (§4.1). Without a live Company credential nothing can confirm it, and the link stays as it is.
4. **Company-level.** E-03 with the Company token, after its ordinary refresh. Any successful Company-token call means
   the company install is live, whatever `items[]` holds. Only a 401 followed by a rejected refresh confirms.
5. **E-03's flag.** An `items[]` entry with an explicit `isInstalled: false` for the location may confirm a
   location-level uninstall only after E05 has shown what the flag means (config `ghlInstalledFlagTrusted`, default
   `false`). The field is optional [AU24·D]; a missing field, a missing entry or `true` never confirms (§2.2 step 5
   treats a missing field as "install unconfirmed", not as "uninstalled").
6. **Not confirmed:** audit `STALE_UNINSTALL`, change nothing. A read that fails without an auth answer (5xx,
   timeout) retries per §14.3 step 7a and changes nothing meanwhile.
7. **Confirmed:** one transaction that re-reads the credential and the link `FOR UPDATE`, then runs
   `UPDATE ghl_credentials SET status = 'REVOKED', <every ciphertext> = NULL … WHERE credential_id = :id AND
   generation = :g AND status <> 'REVOKED'`, and, only if that matched a row (or the link has no credential),
   `UPDATE ghl_location_links SET state = 'UNINSTALLED' … WHERE link_id = :l AND install_generation = :ig AND
   state <> 'UNINSTALLED'`. If either update matches nothing, the transaction rolls back and `STALE_UNINSTALL` is
   audited: a reinstall in between advanced a fence (§4.1, the `INSTALL` row above). A link still in
   `PENDING_MAPPING` goes to `UNINSTALLED` with its NULL dealership, which the §3.2 CHECKs allow. Then exception
   `GHL_UNINSTALLED`.
8. **Company-level, confirmed:** the Company credential is revoked under its own `generation` fence and, in the same
   transaction and only if that update matched, every `ACTIVE` link whose credential the company minted is set
   `PAUSED` with `GHL_UNINSTALLED`. What a company uninstall does to location tokens is not documented, so such a link
   resumes only after a read with its own token succeeds and an operator confirms.
A real uninstall that leaves its token working is never confirmed by us. It surfaces later as 401s and
`REAUTH_REQUIRED` (§2.5), or an operator retires the link by hand.

### 14.5 Health
About every 3 days GHL checks each URL that received more than 10,000 webhooks in the window; below 90% success it
sends a warning, a second flag pauses delivery until the events are re-enabled in the marketplace dashboard [WH19·D].
A failed manual resend starts no retry cycle of its own [WH20·D]. We track our own daily 2xx ratio and alert below 97%;
`GHL_WEBHOOK_PAUSED` opens when the operator reports GHL's warning or when no delivery arrives for 24 hours while
installs are active. The dashboard keeps logs for 30 days [WH12·D]; we null `payload` after 30 days and keep the
metadata.

### 14.6 Table
```sql
CREATE TABLE ghl_webhook_deliveries (
  delivery_id      text PRIMARY KEY,                       -- ghw_<id>
  dedupe_key       text NOT NULL UNIQUE,
  webhook_id       text,
  event_type       text NOT NULL,
  ghl_location_id  text,
  ghl_company_id   text,
  tenant_id        text REFERENCES tenants(tenant_id),         -- set at routing, from the link only
  dealership_id    text,
  sig_basis        text NOT NULL CHECK (sig_basis IN ('raw', 'reserialized')),
  body_sha256      text NOT NULL,
  payload          jsonb,                                  -- nulled after 30 days
  event_timestamp  timestamptz,
  received_at      timestamptz NOT NULL DEFAULT now(),
  state            text NOT NULL DEFAULT 'RECEIVED' CHECK (state IN ('RECEIVED', 'DONE', 'IGNORED', 'DEAD')),
  attempts         integer NOT NULL DEFAULT 0,
  locked_until     timestamptz,                            -- retry backoff (§14.3 step 7)
  last_error       text,
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CHECK ((tenant_id IS NULL) = (dealership_id IS NULL)),
  -- Unrouted until processed; a routed delivery has a dealership, except an INSTALL (routed before any link
  -- lookup, §14.3 step 7) or an UNINSTALL of an unmapped location or of a company (X1).
  CHECK (dealership_id IS NOT NULL OR state IN ('RECEIVED', 'IGNORED', 'DEAD') OR event_type IN ('INSTALL', 'UNINSTALL'))
);
CREATE INDEX ghl_webhooks_ready ON ghl_webhook_deliveries(state, received_at);

-- Coalesced re-reads triggered by webhooks (§14.3 step 7a). Reads only; writes go through ghl_operations.
CREATE TABLE ghl_entity_refreshes (
  refresh_id          text PRIMARY KEY,                      -- ger_<id>
  tenant_id           text REFERENCES tenants(tenant_id),
  dealership_id       text,
  scope_key           text NOT NULL,                         -- 'loc:<ghl_location_id>' or 'co:<ghl_company_id>'
  entity_kind         text NOT NULL CHECK (entity_kind IN ('APPOINTMENT', 'OPPORTUNITY', 'CONTACT', 'INSTALL', 'UNINSTALL')),
  entity_id           text NOT NULL,                         -- GHL id; for INSTALL/UNINSTALL the location or company id
  state               text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'RUNNING', 'DONE', 'DEAD')),
  priority            integer NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  attempts            integer NOT NULL DEFAULT 0,
  available_at        timestamptz NOT NULL DEFAULT now(),
  locked_until        timestamptz,
  source_delivery_id  text REFERENCES ghl_webhook_deliveries(delivery_id),   -- the first delivery that asked
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CHECK ((tenant_id IS NULL) = (dealership_id IS NULL)),
  CHECK (dealership_id IS NOT NULL OR entity_kind IN ('INSTALL', 'UNINSTALL'))
);
CREATE UNIQUE INDEX ghl_refresh_one_pending ON ghl_entity_refreshes(scope_key, entity_kind, entity_id)
  WHERE state = 'PENDING';
CREATE INDEX ghl_refresh_ready ON ghl_entity_refreshes(state, priority, available_at);
```

---

## 15. Provider rate limits

### 15.1 Facts
Defaults are 100 requests per 10 s (burst) and 200,000 per 24 h (daily), per Marketplace app per location or company
[WH21·D]; limits can be customized, so headers are authoritative [WH22·D]. Both windows are fixed, start at the first
counted request and do not slide; a 429 neither counts nor extends a window [WH23·D]. Every rate-limited response,
429 included, carries `X-RateLimit-Limit-Daily`, `X-RateLimit-Daily-Remaining`, `X-RateLimit-Daily-Reset` (a ms
duration, 86400000 when no window runs), `X-RateLimit-Max`, `X-RateLimit-Remaining` and
`X-RateLimit-Interval-Milliseconds` (the window length, not the time left) [WH24·D]. A 429 body is
`{statusCode: 429, message: "Too Many Requests"}` with no `Retry-After`, detected by status [WH25·D] [CO28·D]. One
limiter must be shared by everything using an install or PIT [WH26·D]. PIT burst is per PIT and survives rotation;
PIT daily is shared by **all** PITs of the location; apps keep their own counters [WH27·D]. The endpoint pages list no
429 [CO28·D] [WH29·D].

### 15.2 Buckets
| Mode | Burst bucket | Daily bucket |
|---|---|---|
| Marketplace app, Location token | `app:<client_id>:loc:<locationId>` | same key, kind daily |
| Marketplace app, Company token | `app:<client_id>:co:<companyId>` | same key, kind daily |
| PIT | `pit:<credential_id>:loc:<locationId>` | `pitday:loc:<locationId>` (shared with every other PIT integration of that location) |

```sql
CREATE TABLE ghl_rate_buckets (
  bucket_key         text NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('burst', 'daily')),
  limit_max          integer NOT NULL,       -- X-RateLimit-Max or X-RateLimit-Limit-Daily; defaults 100 and 200000
  window_ms          integer NOT NULL,       -- 10000 or 86400000
  window_started_at  timestamptz,            -- our estimate; corrected by headers
  used               integer NOT NULL DEFAULT 0,
  remaining_hint     integer,                -- last header value
  paused_until       timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_key, kind)
);
```
`acquire` is one atomic `UPDATE … RETURNING` per bucket: reset the window if it has passed, refuse if
`paused_until > now()`, refuse if `used` has reached the priority's cap, else `used + 1`. It is a short transaction of
its own (G1). The table makes the limiter correct with more than one cloud process, which the PGlite pilot does not
have but a Postgres deployment may.

### 15.3 Our budget (engineering defaults, not benchmarked, configurable as D11 asks)
| Priority | Calls | Burst cap (share of `limit_max`) |
|---|---|---|
| P0 | free slots for a conversation in `SCHEDULING`, appointment create, V1 verify | 90% |
| P1 | contact and opportunity writes | 70% |
| P2 | reconciliation reads | 50% |
| P3 | drift checks, V2/V4 sweeps, opportunity snapshots | 30% |
Daily cap for our own use: 25% of the daily limit in app mode, 10% in PIT mode (the PIT daily counter is shared with
the dealer's other integrations). `GHL_RATE_DAILY_EXHAUSTED` opens when a daily bucket pauses.

**Per booked lead**, about 12 calls: contact 2–4, opportunity 2–3, free slots 1–2, create and verify 2–3, stage 2.
At 100 per 10 s that is roughly 8 bookings per 10 s per location, far above a dealership's volume; burst only matters
during backfills and sweeps, which is why P3 is capped lowest. Polling without webhooks: V2 two reads per appointment,
the drift check about 6 calls per location per day, one opportunity snapshot per open managed lead every 6 hours
(at most 200 per run).

### 15.4 After every response
Update the buckets from the headers. `X-RateLimit-Remaining = 0` → `paused_until = now() + Interval-Milliseconds`
(the full window, since the header gives its length, not the time left). `X-RateLimit-Daily-Remaining = 0` →
`paused_until = now() + Daily-Reset`. A 429 on a read: wait, then retry within the read budget (§16.4). A 429 on a
write: the page says an over-limit request "is rejected before the endpoint runs", and that a request rejected with
a 429 is not counted [WH23·D]. We therefore return the operation to `PREPARED`. No page says in so many words that
such a request applied nothing, so the resend is still not blind. Every create kind runs its reconcile-first read
again before the next send (§16.4), and E26 checks that a 429'd create leaves nothing behind.

---

## 16. Interrupted operations and retries

### 16.1 The ledger
```sql
CREATE TABLE ghl_operations (
  ghl_op_id           text PRIMARY KEY,                                   -- gop_<id>
  tenant_id           text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id       text NOT NULL,
  link_id             text NOT NULL,
  ghl_location_id     text NOT NULL,
  lead_id             text,                                               -- pair key below
  appointment_id      text,                                               -- master §2.4 table; pair key below
  kind                text NOT NULL CHECK (kind IN ('CONTACT_CREATE', 'CONTACT_FILL', 'CONTACT_TAG', 'CONTACT_NOTE',
                                                    'OPPORTUNITY_CREATE', 'OPPORTUNITY_STAGE', 'OPPORTUNITY_VALUE',
                                                    'APPOINTMENT_CREATE', 'APPOINTMENT_CANCEL')),
  operation_key       text NOT NULL,
  dedupe_scope        text,                 -- serialization scope: cal:<calendar_id>, contact:<loc>:<sha256(phone)>
  marker              text,                 -- ML-xxxxxx written into the GHL object
  payload             jsonb NOT NULL,       -- the request as built; never a token
  payload_hash        text NOT NULL,        -- sha256(canonicalJson(payload)), REPO src/shared/crypto.ts
  state               text NOT NULL CHECK (state IN ('PREPARED', 'SENT', 'ACKNOWLEDGED', 'CONFIRMED', 'DIVERGED',
                                                     'UNKNOWN', 'REJECTED', 'CANCELLED')),
  attempt_no          integer NOT NULL DEFAULT 0,   -- +1 on PREPARED → SENT; fences late responses (like jobs.attempt_no, I6)
  not_sent_retries    integer NOT NULL DEFAULT 0,
  rearm_count         integer NOT NULL DEFAULT 0,   -- +1 each time prepare() re-arms a REJECTED or CANCELLED row (§17.2)
  priority            integer NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  available_at        timestamptz NOT NULL DEFAULT now(),
  executor_id         text,
  sent_lease_until    timestamptz,
  http_status         integer,
  external_id         text,                 -- GHL object id once known
  result              jsonb,                -- redacted summary of the response
  failure_reason      text,
  next_reconcile_at   timestamptz,
  reconcile_attempts  integer NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (link_id, dealership_id, ghl_location_id) REFERENCES ghl_location_links(link_id, dealership_id, ghl_location_id),
  FOREIGN KEY (lead_id, dealership_id) REFERENCES leads(lead_id, dealership_id),
  FOREIGN KEY (appointment_id, dealership_id) REFERENCES appointments(appointment_id, dealership_id),
  UNIQUE (tenant_id, operation_key)
);
CREATE INDEX ghl_ops_ready ON ghl_operations(state, available_at, priority);
CREATE INDEX ghl_ops_reconcile ON ghl_operations(next_reconcile_at) WHERE state IN ('UNKNOWN', 'ACKNOWLEDGED');
-- At most one write in flight per scope: one appointment create per calendar, one contact create per phone or email.
CREATE UNIQUE INDEX ghl_ops_one_sent_per_scope ON ghl_operations(dedupe_scope)
  WHERE state = 'SENT' AND dedupe_scope IS NOT NULL;
```
**Why a new table and not `business_operations`:** `business_operations.account_id` and `jobs.device_id` are
`NOT NULL` (REPO `0001_init.ts`) because those operations run in a salesperson's browser on a device. GHL operations
run in the cloud for a dealership. Making those columns nullable would loosen the worker's contract; a sibling table
with the same discipline does not.

| `business_operations` / `jobs` (REPO) | `ghl_operations` |
|---|---|
| `PENDING` / `QUEUED`, `CLAIMED` | `PREPARED` |
| `jobs.SENDING` (after begin-send) | `SENT` |
| — (the worker verifies before reporting) | `ACKNOWLEDGED` (2xx received, not yet read back) |
| `DONE` / `VERIFIED` | `CONFIRMED` |
| `IN_DOUBT` / `UNKNOWN` | `UNKNOWN` |
| `FAILED` | `REJECTED` |
| `CANCELLED` | `CANCELLED` |
| — | `DIVERGED` (exists but differs from what we asked) |

### 16.2 State machine
| From | To | Trigger |
|---|---|---|
| (none) | `PREPARED` | inserted in the same transaction as its cause (e.g. the `appointments` row going `BOOKING`) |
| `PREPARED` | `CANCELLED` | the cause was withdrawn or an operator cancelled; nothing was sent |
| `PREPARED` | `CONFIRMED` | the reconcile-first read found the object (`already_done`) |
| `PREPARED` | `REJECTED` | pre-send check failed (slot gone, slot held by another booking (§11.3), config drift, contact gone) |
| `PREPARED` | `SENT` | transaction: `attempt_no + 1`, `executor_id`, `sent_lease_until = now() + 90 s`; scope index and lookup fence (§6) must allow it. The token is resolved and `RateLimiter.acquire` has returned **before** this transaction (§11.3 step 3a), so a refresh or limiter wait never runs down the lease and a never-sent request is never reaped to `UNKNOWN` |
| `REJECTED`, `CANCELLED` | `PREPARED` (re-armed) | `prepare(…, rearm: true)` on that row: new payload and hash, `rearm_count + 1`, `finished_at = NULL`, audit `GHL_OP_REARMED` (§17.2) |
| `SENT` | `PREPARED` | provably not sent (§16.3); or 429 (the page says the request "is rejected before the endpoint runs" [WH23·D]); or 401 before a successful refresh, once per attempt. For a 401 this is **inferred**: GHL documents the 401 body [CO27·D], not that an auth rejection applied nothing (E26). Each return to `PREPARED` repeats the kind's reconcile-first read before the next send (§16.4) |
| `SENT` | `ACKNOWLEDGED` | 2xx with a parseable body; or, for `OPPORTUNITY_CREATE` only, a 400 that passes the duplicate test of §7.3 rule 3 (`external_id = meta.existingId` when present) |
| `SENT` | `REJECTED` | 400, 403, 404 on a known-id write or a create path, 422 (§18.1). For `APPOINTMENT_CREATE` the same four, each only after the §13 window read shows our event absent; only a 400 or 422 can mean `SLOT_TAKEN`, and a 403 or 404 makes the appointment `FAILED` with `BOOKING_RESULT` failed (§1.5 M10). For `OPPORTUNITY_CREATE`, a 400 that passes the duplicate test goes to `ACKNOWLEDGED` instead |
| `SENT` | `UNKNOWN` | timeout after the connection was made, reset, 5xx, unparseable 2xx, 409 or any undocumented status, or `sent_lease_until` passed (crash). For `APPOINTMENT_CREATE` these never take the §13 slot-gone path |
| `ACKNOWLEDGED` | `CONFIRMED` | read-back matches. This transaction, like every transition into `CONFIRMED`, also writes the follow-up rows: the `ghl_contacts` row with its identity hashes (§5.6), the `ghl_opportunities` and `ghl_lead_opportunities` rows, or the appointment `BOOKED` |
| `ACKNOWLEDGED` | `DIVERGED` | read-back differs |
| `ACKNOWLEDGED` | `UNKNOWN` | the object is not found after the settle window (should not happen; exception) |
| `UNKNOWN` | `CONFIRMED` | a reconciliation read found a match |
| `UNKNOWN` | `PREPARED` | definitive absence: an operator confirmed it, or (only after E10/E19 show read-after-write consistency for that read) two absent reads at least the settle window apart |
| `UNKNOWN` | `CANCELLED` | an operator abandoned it |
Every transition is one `UPDATE … WHERE ghl_op_id = $1 AND state = $from AND attempt_no = $attempt`; a late answer
from an older attempt changes nothing. `CONFIRMED`, `REJECTED`, `DIVERGED` and `CANCELLED` set `finished_at`. Only a
re-arm clears it again.

### 16.3 Provably not sent
A request counts as not sent only when Node failed before any request byte could reach GHL: DNS failure, connection
refused, connect timeout, or TLS handshake failure, all signalled by the HTTP client before the request is written. The
client is configured with a separate connect timeout (5 s) and response timeout (20 s) so the two cases stay
distinguishable; the exact error codes are pinned by a unit test against the fake server (T-G09), not assumed here.
No usable token or a refused limiter acquire happens before `SENT` and never reaches this table.

### 16.4 Retry rules
| Case | Rule |
|---|---|
| Read (GET, `POST /contacts/search`) | up to 4 retries, full-jitter exponential backoff from 500 ms, cap 8 s, at most 20 s total; retried on 5xx, timeouts, resets and 429 (after the header wait); not on other 4xx |
| Write, provably not sent | back to `PREPARED`, `available_at` after 1 s, 5 s, 30 s, 2 min, 10 min; the 6th → `REJECTED` (`NOT_SENT_EXHAUSTED`) and an exception. The pattern is the same as the worker's `maxNotSentRetries`, but the count deliberately differs from its default of 3 (REPO `src/cloud/context.ts`). A cloud-side DNS or connect failure is usually a network or GHL outage lasting minutes, and three retries over 36 s would fail a booking the buyer has already agreed to. The count is its own config key, `ghlMaxNotSentRetries = 5` |
| Write, 429 | `PREPARED`, `available_at = paused_until`; not counted as a retry |
| Write, 401 | refresh (single flight, §4.3), then `PREPARED` once; a second 401 → credential `REAUTH_REQUIRED`, operation stays `PREPARED`. "A 401 applied nothing" is inferred (§16.2) |
| Write, ambiguous | **never resent.** `UNKNOWN`; reconciliation reads at +30 s, +2 min, +10 min, +30 min, +2 h, +6 h, then daily for 7 days |
| Exceptions | `APPOINTMENT_CREATE` `UNKNOWN` opens `BOOKING_UNKNOWN` (critical, master §7.5) at once. Other kinds open `GHL_OPERATION_UNKNOWN` after 2 h, or at once when another lead waits on the operation's lookup fence (§6) |
**Reconcile first on every resend, for every create kind.** Whenever a write returns to `PREPARED` (not sent, 429,
401, operator "does not exist", re-arm), its next send is preceded by the kind's §17.2 reconciliation read, exactly
as on the first attempt. That read is `CONTACT_CREATE` §5.3 steps 1a–3, `CONTACT_NOTE` E-13, `OPPORTUNITY_CREATE`
E-15 and `APPOINTMENT_CREATE` §11.3 step 2. A found object → `CONFIRMED` (`already_done`), no send. "Back to
`PREPARED`" therefore rests on GHL's documented answer *and* a read, never on the answer alone.

The first reconciliation read waits 30 s because contact search lags by "a few seconds" [CO06·D] and calendar read
consistency is undocumented; E10 and E19 measure the real settle windows.

### 16.5 Crash points
| Crash after | Ledger shows | Recovery |
|---|---|---|
| The cause's transaction, before `PREPARED` | nothing (same transaction) | the cause is re-evaluated by its own loop |
| `PREPARED` committed | `PREPARED` | the runner picks it up; reconcile-first read; send |
| `SENT` committed, request not yet written | `SENT` | lease passes → `UNKNOWN` → reads find nothing → stays `UNKNOWN` until an operator confirms absence (rare; the price of never guessing) |
| Request written, no response | `SENT` | same, but reads may find the object → `CONFIRMED` |
| 2xx received, not committed | `SENT` | lease passes → `UNKNOWN` → read finds it → `CONFIRMED` |
| `ACKNOWLEDGED` committed, verify not done | `ACKNOWLEDGED` | the reconcile sweep runs the verify read (reads are safe) |
| `CONFIRMED` committed | `CONFIRMED` | the follow-up rows (appointment `BOOKED`, lead event) are in the same transaction, so nothing is half-done |
| Refresh response received, not stored | credential `REFRESHING` with an expired lock | the §4.3 credential reaper moves it to `REFRESH_UNKNOWN`; the next refresh follows the `REFRESH_UNKNOWN` rules |
| Webhook delivery or entity refresh mid-processing | `RECEIVED` (rolled back) or refresh `RUNNING` | the delivery is claimed again; the refresh reaper returns `RUNNING` to `PENDING` (§14.3 step 7a) |
The existing 5-second sweep (master §0.3) runs three reapers: the credential reaper (§4.3), the entity-refresh reaper
(§14.3 step 7a) and this one for the ledger:
```sql
UPDATE ghl_operations SET state = 'UNKNOWN', failure_reason = 'LEASE_EXPIRED_DURING_SEND',
       next_reconcile_at = now() + interval '30 seconds', updated_at = now()
 WHERE state = 'SENT' AND sent_lease_until < now();
```

---

## 17. Idempotency

### 17.1 GHL gives us none
Neither the OpenAPI file nor the marketplace create page has an idempotency field or an `Idempotency-Key` header for
appointments [CA36·D]. The research found none on Upsert Contact or in the contacts and calendars sections of the v3
index; the only idempotency lines were on unrelated endpoints, and the opportunities section was not checked [WH28·I].
So every create is treated as non-idempotent, and we send no `Idempotency-Key` header: an undocumented header would
suggest a guarantee nobody gave. Our idempotency is our own: a unique operation key, a durable pre-action record, a
marker written into the GHL object, and reconciliation by reading.

### 17.2 Operation keys, markers and reconciliation reads
| Kind | `operation_key` | On payload mismatch | Reconciliation read and match | Marker |
|---|---|---|---|---|
| `CONTACT_CREATE` | `ghl_contact:<lead_id>` | return existing | local identity match; E-06 by email/phone; E-07 by lead-ref field | contact field = `lead_id` |
| `CONTACT_FILL` | `ghl_contact_fill:<lead_id>:<field>:<sha256(value)[0:12]>` | error | E-08 field value | — |
| `CONTACT_TAG` | `ghl_tag:<lead_id>:<tag>` | — | E-08 tags contain the tag | the tag |
| `CONTACT_NOTE` | `ghl_note:<lead_id>:<note_kind>:<ref>` | return existing | E-13 note body contains the marker | `ML-xxxxxx` in body |
| `OPPORTUNITY_CREATE` | `ghl_opp:<ghl_location_id>:<ghl_contact_id>:<pipeline_id>` (one per contact per pipeline, §7.3 rule 1) | return existing (a second lead of the same contact is linked to the result) | E-15 by contactId and pipelineId; any open item is the one (ours by lead-id field, else foreign) | opportunity field = `first_lead_id` |
| `OPPORTUNITY_STAGE` | `ghl_opp_stage:<opp_row_id>:<stage_key>:<cause_event_id>` | — | E-16 stage id | — |
| `OPPORTUNITY_VALUE` | `ghl_opp_value:<opp_row_id>:v<vehicle_version>` | — | E-16 monetaryValue | — |
| `APPOINTMENT_CREATE` | `book:<lead_id>:<slot_id>` (master §2.7) | error | E-21 window, rule M | `ML-xxxxxx` in title and description |
| `APPOINTMENT_CANCEL` | `ghl_appt_cancel:<appointment_id>` | — | E-23 status `cancelled` | — |
Keys are unique per tenant (`UNIQUE (tenant_id, operation_key)`), like `business_operations`. A mismatching payload
for an existing key follows `requestOperation`'s two modes (REPO `jobs.ts`): `error` raises
`409 OPERATION_KEY_PAYLOAD_MISMATCH`, `return existing` hands back the existing row.

**An existing key in a terminal no-effect state.** A row that is `REJECTED` or `CANCELLED` recorded that nothing
was applied. Handing it back would make that key unusable for good. One case: `book:<lead_id>:<slot_id>` was
`REJECTED` with `SLOT_GONE`, the slot frees up again, and the lead picks it again. So `prepare()` takes `rearm: true`.
On such a row it re-arms it in place: `PREPARED`, the new payload and hash, `rearm_count + 1`, `finished_at` NULL,
`failure_reason` kept in the audit row `GHL_OP_REARMED`. The re-armed send still starts with its reconcile-first read
(§16.4), so an earlier attempt that did land is found rather than duplicated. The marker is unchanged, so that read
matches any attempt. `UNKNOWN` and `DIVERGED` rows are never re-armed: they wait for a read or an operator. A
`CONFIRMED` row is returned as is. The booking pipeline passes `rearm: true` for a re-picked slot. How master §2.7
reuses its `appointments` row for the same key is master's rule; this spec flags it for master §2.7. Tag, stage and cancel writes are
probably idempotent by nature (setting the same value twice), but that is undocumented, so they are ledgered too; their
reconciliation read is cheap, and a read showing the wanted state resolves them.

### 17.3 Our side of webhooks
`dedupe_key` (§14.3) makes delivery handling at most once per delivery. Entity refreshes are coalesced by the
`ghl_refresh_one_pending` index (§14.6), so a duplicate that slipped through causes one extra read at most. An
`UNINSTALL` duplicate changes nothing until an auth failure confirms it, under the credential and link fences (§14.4).

---

## 18. Error recovery

### 18.1 Response classification (`GhlClient`)
| Observation | Class | Read | Write after `SENT` |
|---|---|---|---|
| 2xx, body parses, expected id present | ok | use it | `ACKNOWLEDGED` |
| 2xx, body does not parse or id missing | ambiguous | retry | `UNKNOWN` |
| 400 on `OPPORTUNITY_CREATE` that passes the duplicate test of §7.3 rule 3 (`code` equal to, or a `message` containing, `OPPORTUNITY_NO_DUPLICATE`; provisional until E14) [OP34·D] | exists | — | `ACKNOWLEDGED` with `external_id = meta.existingId` when present; the read-back links the existing opportunity (§7.3 rule 3). Never a plain `REJECTED` |
| 400 `{statusCode, message}` [CO27·D], any other | rejected | no retry | `REJECTED` (appointment create: read first, §13) |
| 401 [CO27·D] | auth | refresh once, retry once | `PREPARED` once after refresh; again → `REAUTH_REQUIRED` |
| 403 (not listed on the pages read) | permission (inferred) | no retry | `REJECTED` + `GHL_SCOPE_MISSING` (appointment create: read first, never "slot taken", §13) |
| 404 on a GET by id | gone (inferred) | mark the entity `GONE` | — |
| 404 on a PUT by id | gone (inferred) | — | `REJECTED`, entity `GONE` |
| 404 on a create path | configuration | — | `REJECTED` + `GHL_CONFIG_DRIFT`; a missing route applied nothing (inferred). Appointment create: read first, never "slot taken" (§13) |
| 409 or any other undocumented status | ambiguous | retry once | `UNKNOWN` (appointment create: no slot inference, §13) |
| 422 `{statusCode, message: string[], error}` [CO27·D] | rejected | no retry | `REJECTED` (appointment create: read first, §13) |
| 429 [WH25·D] | rate | wait per headers | `PREPARED`; reconcile-first read before the next send (§16.4) |
| 5xx, timeout after connect, reset | ambiguous | retry | `UNKNOWN` (appointment create: no slot inference, §13) |
| DNS, refused, connect timeout, TLS handshake | not sent | retry | `PREPARED` |
| A rejection naming the `Version` header (shape undocumented [AU05·D]) | configuration | — | `REJECTED` + `GHL_VERSION_REJECTED` |
Treating 400 and 422 as "nothing applied" is documented only for the uniqueness case [CO14·D] and inferred elsewhere;
E17 and E26 test it for appointment and contact creates.

### 18.2 Exceptions (added to master §7.5's `exceptions.kind`)
| Kind | Opens when | Resolves when | Severity | Operator action |
|---|---|---|---|---|
| `GHL_AUTH_REQUIRED` | credential `REAUTH_REQUIRED` or `REVOKED` | credential `ACTIVE` | critical | reinstall the app or paste a new PIT |
| `GHL_SCOPE_MISSING` | 403, or `granted_scopes` lacks a required scope | scopes present | critical | new app draft version with the scope [AU28·D], or edit the PIT's scopes [AU36·D] |
| `GHL_MAPPING_REQUIRED` | a link is `PENDING_MAPPING` | mapped or dismissed | warning | map it (§3.3) |
| `GHL_CONFIG_DRIFT` | daily check: calendar, pipeline, stage or custom field missing or changed | the check passes | warning | fix the binding |
| `GHL_TIMEZONE_MISMATCH` | §10 T3 or T4 | zones equal | critical (booking paused) | fix one side |
| `BOOKING_UNKNOWN` (master) | `APPOINTMENT_CREATE` `UNKNOWN` | `CONFIRMED`, `PREPARED` or `CANCELLED` | critical | §18.4 |
| `GHL_OPERATION_UNKNOWN` | another kind `UNKNOWN` for 2 h, or at once when a lead waits on its fence (§6) | resolved | warning | look in GHL, confirm present or absent; the exception lists the leads waiting on it |
| `GHL_APPOINTMENT_DIVERGED` | `DIVERGED` | resolved by an operator | critical | compare in GHL, decide |
| `GHL_APPOINTMENT_CHANGED` | V2 or V3 found a staff change | the lead engine handled the lead event | info | none |
| `GHL_RATE_DAILY_EXHAUSTED` | a daily bucket paused | the window reset | warning | none, or ask GHL for a higher limit |
| `GHL_UNINSTALLED` | an `UNINSTALL` confirmed by an auth failure (§14.4) | reinstalled | critical | reinstall or retire the link |
| `GHL_WEBHOOK_PAUSED` | §14.5 | deliveries resume | warning | re-enable the events in the marketplace dashboard [WH19·D] |
| `GHL_WEBHOOK_DEAD` | a delivery or an entity refresh went `DEAD` (§14.3 steps 7, 7a) | an operator dismissed it | warning | none needed for correctness (the sweeps cover it); look for a bug |
| `GHL_PIT_ROTATION_DUE` | day 80 after creation | rotated | info, warning from day 88 | §4.5 |
| `GHL_PROVIDER_DOWN` | the breaker open for 15 min | closed | warning | none |
| `GHL_VERSION_REJECTED` | §18.1 | a release with a supported version | critical | engineering |

### 18.3 Circuit breaker
Per location: 5 ambiguous outcomes (5xx, timeouts, resets) within 2 minutes open the breaker for 60 seconds; then one
P2 read probes it. While open, availability raises `ProviderUnavailableError` and writes stay `PREPARED`.

### 18.4 Resolving `BOOKING_UNKNOWN` by hand
The dashboard shows what should exist: calendar, local start and end, GHL contact, marker. The operator looks in the
GHL calendar and presses one of:
- **"It exists"** and enters the event id → the cloud reads it (E-23) and applies rule M → `CONFIRMED`,
  `match_basis = OPERATOR`.
- **"It does not exist"** → `PREPARED`; the next attempt still starts with the reconcile-first read (§11 step 2).
Both are audited with the staff user id. Until one is pressed, the slot stays hidden from offers.

### 18.5 Drift check (daily, P3, per active link)
Re-read E-04 (timezone, name), E-19 (calendar present, same type), E-14 (pipeline and every `stage_map` id present),
E-05 (every `custom_field_ids` id present with the same data type). Pass → `verified_at = now()`. Fail →
`GHL_CONFIG_DRIFT`; booking pauses on calendar or timezone failures, other syncs pause on pipeline or field failures.

---

## 19. Cross-tenant data isolation

| ID | Rule | Enforced by |
|---|---|---|
| X1 | Every GHL row that holds tenant data carries `tenant_id` and `dealership_id`, and the pair must be a real dealership of that tenant. This is enforced by `FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id)` (§3.2) rather than by convention. Rows that carry a `link_id` must also match that link's dealership and, where they carry `ghl_location_id`, its location. Their lead, vehicle, listing, appointment and opportunity-row references go through (id, `dealership_id`) pair keys (§3.2), so a row cannot pair dealership A with B's lead, appointment or opportunity row. Exceptions, each with its CHECK: a link in `PENDING_MAPPING`, or `UNINSTALLED` before it was ever mapped (`ghl_location_links`); a location credential before mapping and a Dreidas-operated Company credential (`ghl_credentials`; neither can be used for sub-account calls); a webhook delivery before routing, an `INSTALL`, or an `UNINSTALL` of an unmapped location or a company (`ghl_webhook_deliveries`); an `INSTALL`/`UNINSTALL` refresh of the same (`ghl_entity_refreshes`). The unmapped links and credentials carry `owner_tenant_id` instead, so they still record whose they are (X8). Two tables are exceptions without a CHECK. `ghl_oauth_sessions` carries `tenant_id` only, the tenant the connection is for (NULL for a Dreidas-operated agency): a session connects an agency or a location before any dealership is chosen. `ghl_rate_buckets` carries neither column: it is an infrastructure counter keyed by app or PIT and by location or company, holds no tenant data, and its location key maps to one dealership through X2 | DDL in §2.2, §3, §4, §5, §7, §14, §15, §16 |
| X2 | One location to one dealership, one live location per dealership | `ghl_links_one_per_location`, `ghl_links_one_per_dealership` |
| X3 | A call resolves its credential from the dealership through the `ACTIVE` link, then asserts that the `locationId` in the path, query and body equals both the credential's and the link's; on a mismatch it throws before any network I/O | `GhlClient.call` |
| X4 | Any response object with a `locationId` must equal the expected one, else it is discarded and an exception opens | response guard |
| X5 | GHL ids are never looked up without their location: every map lookup includes `ghl_location_id` | indexes in §5, §7 |
| X6 | The Company token is used only by E-02 and E-03 (onboarding, location re-mints §4.3, install and uninstall checks §14.4); sub-account endpoints accept only `AccessToken<'location'>` | types (§21) and a runtime check |
| X7 | Webhook rows get `tenant_id` and `dealership_id` only from the link of their `locationId`; unknown → `IGNORED`. An `INSTALL` is routed before the link lookup and gets neither | §14.3 step 7 |
| X8 | Every GHL admin route goes through `assertTenantAccess` (REPO `src/cloud/services/util.ts`: a `platform_admin` passes for any tenant, anyone else only for their own). **Connecting:** a platform admin for a Dreidas-operated agency (session `tenant_id` NULL) or on a tenant's behalf; a tenant admin only for their own tenant (GD1 B). **Ownership:** every link and credential carries `owner_tenant_id`, copied at insert from the OAuth session, the PIT entry or the parent Company credential; NULL means Dreidas platform. **Mapping:** a pending link with `owner_tenant_id` NULL is listed for and mapped by platform admins only; one with an owner is listed only for that tenant's admins and platform admins, and `assertTenantAccess(owner_tenant_id)` runs before the mapping. The target dealership must belong to the owner: `CHECK (owner_tenant_id IS NULL OR tenant_id IS NULL OR tenant_id = owner_tenant_id)` on both tables, so a group-B location can never be mapped to a group-A dealership | admin API; CHECKs in §3.2 and §4.1 |
| X9 | **Environment wall.** A lead whose account has `platform = 'testmarket'` syncs only to a `sandbox` link; a `production` link accepts only `facebook_marketplace` leads | check in `prepare()` |
| X10 | Audit rows for GHL actions carry `tenant_id`; webhook payloads are never logged | `audit()` |
| X11 | Rate buckets are per location, so one dealership's backlog cannot spend another's budget | §15.2 |
| X12 | The token encryption key is not in the database or its backups | §4.1 |

Tests (part of T-G26): dealership A's operation cannot resolve B's credential; a location mismatch sends nothing (the
fake server records zero requests); a webhook with B's `locationId` touches no A row; a tenant admin of A gets 404 on
B's GHL configuration; a tenant admin of A neither sees nor can map a pending link owned by B, mapping B's link to
A's dealership fails the owner CHECK, and a link with `owner_tenant_id` NULL can be mapped only by a platform admin; a
testmarket lead cannot be prepared against a production link; inserting any GHL row that pairs tenant A with a
dealership of tenant B, with B's link or a location other than its link's, or with B's lead, appointment or
opportunity row, fails on a composite foreign key (T-G29).

---

## 20. Security and privacy

### 20.1 Security
- **S1 Secrets.** Client secret and encryption key in files outside the database (§4.1); tokens encrypted with
  per-field additional data; the PIT dashboard field is write-only; tokens never appear in job payloads (the worker
  never sees them), `ghl_operations.payload`, `exceptions.details`, audit data or logs.
- **S2 Redaction gap, to fix first.** `src/shared/log.ts` redacts `token`, keys ending `_token`, `authorization`,
  `code`, `secret` and others (REPO), so `access_token`, `refresh_token`, the `Authorization` header and the OAuth
  `code` are already covered. It does **not** redact `client_secret`, keys ending `_secret`, or camelCase names such
  as `accessToken` and `refreshToken` (lowercased `accesstoken`, `refreshtoken`). Build step B0 (§23) adds them, with a test
  that plants each value and scans the logs (T-G27). GHL tokens are also passed as known secrets to the secret-scan
  tests (REPO `test/pilot.secret-scan.test.ts`).
- **S3 Surfaces.** Default certificate checks to `services.leadconnectorhq.com`, no proxy, no pinning (none is
  documented); webhook signature before parsing (§14.3); OAuth callback bound to the staff session, 10 minutes, used
  once, exact `redirect_uri` (§2.2); only §2.4's scopes.
- **S4 People.** GHL users have a type and a role; Account-type users reach only their assigned sub-accounts
  [AU42·D], so dealership staff are Account-type users of their own location. Who at Dreidas holds GHL logins for dealer
  locations and who may create PITs (agency admins by default, restrictable per user [AU38·D]) follows GD1.
- **S5 Agency blast radius.** A Company credential reaches every mapped location. It has its own key id, is used only
  for onboarding, location re-mints (§4.3) and install and uninstall checks (§14.4), and any other use raises an
  alert.
- **S6 PIT hygiene.** Rotation every 90 days, "expire now" on compromise [AU37·D].
- **S7 No Marketplace secrets.** Nothing from a salesperson's browser session (cookies, tokens) ever goes to GHL
  (CLAUDE.md: no session-token extraction).

### 20.2 Privacy
- **PV1 What goes to GHL by default:** the buyer's display name as Marketplace shows it, the Dreidas lead reference,
  vehicle and listing attribution, the salesperson's display name, appointment times. Not by default: message text,
  buyer profile links, photos. Phone and email only if the buyer typed them and the lead engine stored them as
  structured fields (GD4).
- **PV2 Gate.** Sending buyer data to a dealer's CRM is data processing under O06 / roadmap decision 16 and must be
  approved before any real buyer's data flows. Until then only testmarket data, and only to sandbox locations (X9).
- **PV3 Retention.** Dreidas deletes its own copies under its retention policy. GHL records belong to the dealership's
  CRM, and we never delete them or change their DND settings [CO26·D] (G3, GD11).
- **PV4** Webhook payloads are nulled after 30 days (§14.5); notes carry no message text by default (§5.3).
- **PV5 Outbound messages from GHL.** `toNotify` and the location's workflows may text or email the buyer (§11.2).
  That is the dealership's messaging, under its consent rules; our default is `toNotify = false` until GD7, and
  onboarding reviews the location's workflows for anything that would send a booking link (D12) or a message the
  buyer did not ask for.

---

## 21. Typed interface proposals
Proposed files under `src/cloud/ghl/`. Shapes only; nothing exists yet. `Db` and `StaffPrincipal` are the existing
types (REPO `src/cloud/db/db.ts`, `src/cloud/context.ts`); parsers are zod schemas (REPO `package.json`, zod 3.25.76).

```ts
// types.ts
declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };
export type GhlLocationId = Brand<string, 'GhlLocationId'>;
export type GhlContactId = Brand<string, 'GhlContactId'>;
export type GhlCalendarId = Brand<string, 'GhlCalendarId'>;
export type GhlVersion = 'v3' | '2021-07-28' | '2021-04-15';
export type TokenKind = 'company' | 'location';
export type Priority = 0 | 1 | 2 | 3;

/** A decrypted token held only in memory. reveal() is the one place the secret leaves the object. */
export interface AccessToken<K extends TokenKind> {
  readonly kind: K;
  readonly credentialId: string;
  readonly generation: number;
  readonly locationId: K extends 'location' ? GhlLocationId : null;
  reveal(): string;
}

/** One row per §1.4 endpoint: E-01 'oauth.token' … E-24 'appointments.update'. */
export interface EndpointSpec {
  readonly id: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly path: string;                 // e.g. '/calendars/{calendarId}/free-slots'
  readonly version: GhlVersion;          // one table (§1.4)
  readonly token: TokenKind | 'none';
  readonly scope: string | null;
  readonly effect: 'read' | 'write' | 'auth';
  readonly claims: readonly string[];    // Appendix A ids, e.g. ['CA05', 'CA06']
}

export interface RateHeaders {
  max?: number; remaining?: number; intervalMs?: number; dailyLimit?: number; dailyRemaining?: number; dailyResetMs?: number;
}
export type CallOutcome<T> =
  | { kind: 'ok'; status: number; body: T; rate: RateHeaders }
  | { kind: 'rejected'; status: 400 | 403 | 404 | 422; messages: string[]; rate: RateHeaders }
  /** OPPORTUNITY_CREATE only: 400 OPPORTUNITY_NO_DUPLICATE (§7.3 rule 3). existingId from meta.existingId when present. */
  | { kind: 'exists'; status: 400; code: string | null; existingId: string | null; messages: string[]; rate: RateHeaders }
  | { kind: 'auth'; status: 401 }
  | { kind: 'rate_limited'; waitMs: number; rate: RateHeaders }
  | { kind: 'not_sent'; cause: 'dns' | 'connect_refused' | 'connect_timeout' | 'tls_handshake' }
  | { kind: 'ambiguous'; cause: 'response_timeout' | 'reset' | 'server_error' | 'unparseable' | 'undocumented_status'; status?: number };

// client.ts: never throws for an HTTP outcome; throws (before any I/O) for X3/X6 violations and unknown endpoints.
export interface GhlClient {
  call<T>(req: {
    endpoint: string; token: AccessToken<TokenKind>; locationId: GhlLocationId | null;
    pathParams?: Record<string, string>; query?: Record<string, string | number | boolean>; body?: unknown;
    priority: Priority; parse: (raw: unknown) => T; signal?: AbortSignal;
  }): Promise<CallOutcome<T>>;
}

export interface CredentialStore {
  locationToken(dealershipId: string): Promise<AccessToken<'location'>>;
  companyToken(credentialId: string): Promise<AccessToken<'company'>>;
  /** Single flight per credential, in-process and across processes (§4.3). staleGeneration is the generation of the
   *  token the caller holds: if the row is already past it once the lock is held, no refresh is spent. */
  refresh(credentialId: string, reason: 'proactive' | 'reactive_401' | 'keepalive', staleGeneration: number):
    Promise<AccessToken<TokenKind>>;
  beginPitRotation(credentialId: string, newPit: string, staffUserId: string): Promise<'ACTIVE' | 'VERIFY_FAILED'>;
}

export interface RateLimiter {
  bucketsFor(token: AccessToken<TokenKind>): readonly string[];
  acquire(buckets: readonly string[], priority: Priority, signal?: AbortSignal): Promise<void>;
  observe(buckets: readonly string[], status: number, headers: RateHeaders): Promise<void>;
}

// keys.ts: builders for every §17.2 key, e.g. opKey.contact(leadId) → 'ghl_contact:<lead_id>',
// opKey.book(leadId, slotId) → 'book:<lead_id>:<slot_id>' (master §2.7).
export type OperationKey = Brand<string, 'GhlOperationKey'>;
/** 'ML-' + first 6 base32 characters of sha256(key): the same for every attempt. */
export declare function markerFor(key: OperationKey): string;

// ledger.ts
export type GhlOpKind = 'CONTACT_CREATE' | 'CONTACT_FILL' | 'CONTACT_TAG' | 'CONTACT_NOTE' | 'OPPORTUNITY_CREATE'
  | 'OPPORTUNITY_STAGE' | 'OPPORTUNITY_VALUE' | 'APPOINTMENT_CREATE' | 'APPOINTMENT_CANCEL';
export type GhlOpState = 'PREPARED' | 'SENT' | 'ACKNOWLEDGED' | 'CONFIRMED' | 'DIVERGED' | 'UNKNOWN' | 'REJECTED' | 'CANCELLED';
export interface GhlOperationLedger {
  /** Inside the caller's transaction (no HTTP: G1). Asserts the environment wall (X9). */
  prepare(tx: Db, input: {
    tenantId: string; dealershipId: string; leadId?: string; appointmentId?: string; kind: GhlOpKind;
    operationKey: OperationKey; dedupeScope?: string; payload: unknown; priority?: Priority;
    onPayloadMismatch?: 'error' | 'return_existing';
    /** Re-arm an existing REJECTED or CANCELLED row for this key instead of returning it (§17.2). */
    rearm?: boolean;
  }): Promise<{ opId: string; state: GhlOpState; created: boolean; rearmed: boolean }>;
  /** Its own short transaction; refused by the scope index or the lookup fence (§6). */
  markSent(opId: string, executorId: string, lookupStartedAt?: Date): Promise<{ attemptNo: number } | 'scope_busy' | 'not_prepared'>;
  record(opId: string, attemptNo: number, outcome: CallOutcome<unknown>, externalId?: string): Promise<GhlOpState>;
  confirm(opId: string, evidence: { externalId: string; matchBasis: 'MARKER' | 'NATURAL_KEY' | 'OPERATOR' }): Promise<void>;
  operatorResolve(opId: string, staff: StaffPrincipal, answer: { exists: true; externalId: string } | { exists: false }): Promise<GhlOpState>;
  reapExpiredSends(): Promise<number>;
}

export interface ContactGateway {
  ensureContact(leadId: string): Promise<{ contactId: GhlContactId } | { pending: true }>;   // §5.3
  findDuplicate(locationId: GhlLocationId, by: { email?: string; phoneE164?: string }): Promise<{ contactId: GhlContactId; matchingField: string } | null>;
  findByMarker(locationId: GhlLocationId, leadId: string): Promise<GhlContactId[]>;
}
export interface OpportunityGateway {
  /** §7.3: one opportunity per contact per pipeline; a second lead of the same contact is linked, never created. */
  ensureOpportunity(leadId: string): Promise<{ oppRowId: string; origin: 'CREATED' | 'EXISTING_OURS' | 'EXISTING_FOREIGN' | 'OPERATOR' } | { pending: true }>;
}
// calendar.ts: master §2.7's interface, extended (§1.5 M1)
export interface BookingHint { start: string; end: string; externalContactId: GhlContactId; calendarId: GhlCalendarId; marker: string }
export interface CalendarProvider {
  readonly name: 'internal' | 'ghl';
  availability(dealershipId: string, from: Date, to: Date, durationMin: number):
    Promise<{ slot_id: string; start: string; end: string; timezone: string; display: string }[]>;
  book(req: { operationKey: string; dealershipId: string; start: string; end: string; leadId: string; title: string }):
    Promise<{ external_appointment_id: string }>;
  findByOperationKey(dealershipId: string, operationKey: string, hint?: BookingHint):
    Promise<{ external_appointment_id: string; start: string; end: string; status: string } | null>;
  verify(dealershipId: string, externalAppointmentId: string): Promise<'MATCH' | 'DIVERGED' | 'GONE'>;
  /** §1.5 M5: the dealership resolves the credential (X3) and scopes the id lookup (X5). */
  cancel(dealershipId: string, externalAppointmentId: string): Promise<void>;
}
/** book() and cancel() throw these; the booking pipeline maps them to master §2.7's states. */
export class SlotTakenError extends Error {}               // definitive, nothing created → FAILED, back to SCHEDULING
export class BookingOutcomeUnknownError extends Error {}   // UNKNOWN: never call book() again for this key
export class ProviderUnavailableError extends Error {}     // nothing sent: offer no times now
// ProviderRejectedError: refused for a reason other than the slot → FAILED, BOOKING_RESULT failed (§1.5 M10)
export class ProviderRejectedError extends Error { constructor(readonly reason: string) { super(reason); } }

// webhooks.ts
export interface WebhookVerifier {
  verify(rawBody: Buffer, headers: Readonly<Record<string, string | string[] | undefined>>):
    { ok: true; basis: 'raw' | 'reserialized' } | { ok: false; reason: 'missing_header' | 'bad_signature' };
}

```

---

## 22. Mock, staging and live test plans

### 22.1 Mock: a fake GHL server and contract tests
`test/tools/fake-ghl.ts`, built like the existing testmarket harness (REPO `test/testmarket.test.ts`): a local HTTP
server implementing only the §1.4 endpoints with the documented shapes. Every fake response names the claim it copies;
anything undocumented is a switch, never a baked-in assumption. Switches: latency; apply-then-drop (the write is
stored, the socket closed before the answer); apply-then-500; reject-with-400 for a taken slot; one opportunity per
contact per pipeline with the documented 400 `OPPORTUNITY_NO_DUPLICATE` and `meta.existingId` (and a variant without
`meta`); v3 ignoring `field_value`; 429 with headers and a
fixed-window counter; contact-search index lag; single-use refresh tokens, with an optional grace period; an Ed25519
webhook signer with a test key; duplicate and out-of-order deliveries; ignoring the `timezone` parameter; two creates
racing for one slot.

| Test | Proves |
|---|---|
| T-G01–T-G03 | Every request carries the endpoint table's `Version`; a Company token on a location endpoint (T-G02) and a `locationId` mismatch (T-G03) throw before any request (the fake records 0) |
| T-G04 | 20 concurrent callers with an expired token cause exactly one refresh; all get generation + 1 |
| T-G05 | Two cloud instances on real Postgres (`npm run test:pg`) cause one refresh |
| T-G06 | A crash after the refresh answer, before storing it, leaves `REFRESHING`; the credential reaper turns it into `REFRESH_UNKNOWN` once the lock expires; the fake rejects the old token; a location credential is re-minted from its Company parent; a Company credential goes `REAUTH_REQUIRED` with an exception. Also: a late failure after a lock takeover changes nothing; a late success after a takeover is stored; a double success keeps both pairs, and the alternate is tried on the next 401; a waiter exits at once when the credential goes `REAUTH_REQUIRED` or `REVOKED` |
| T-G07 | PIT rotation: overlap, verify, swap, failure keeps the old token; the mode A to mode B cut-over in the §4.5 order, with operations held `PREPARED` during the gap |
| T-G08 | Limiter: 150 calls in 10 s stay under the caps; the fake's 429 pauses per headers; Daily-Reset is honoured; a 429 does not count |
| T-G09 | Classification: one case per §18.1 row, including the Node error codes that mean "not sent" |
| T-G10 | Contact: local identity match → linked, no call; duplicate found → linked, no write; not found → create (tags in the body, id from `contact.id`) and read-back; 400 uniqueness → linked |
| T-G11 | Contact apply-then-drop → `UNKNOWN` → found by marker after the lag → `CONFIRMED`; the fake counts exactly one create |
| T-G12 | Lookup fence: two leads with one phone, concurrently → one create, even with the fake's duplicate lookup lagging (E11 worst case); a lead behind an `UNKNOWN` create waits with `FENCE_WAIT` and is listed on its exception |
| T-G13 | Opportunity: search before create; forward-only stages, the furthest of a shared opportunity's leads; a staff stage change → `managed = false`, then no writes; a second lead of the same contact → linked to the first lead's opportunity, no second create |
| T-G14 | Availability: `timezone` sent; non-date keys ignored; an offset mismatch rejects the response; in-flight slots hidden; slot ids stable and at most 16 characters |
| T-G15 | Booking happy path: `BOOKED` only after the V1 read |
| T-G16 | Booking apply-then-drop → `UNKNOWN` → no second POST ever → reconciled → `BOOKED` |
| T-G17 | Booking 500 before storing → `UNKNOWN` → reads find nothing → stays `UNKNOWN` with `BOOKING_UNKNOWN`; operator "does not exist" → `PREPARED` → exactly one more POST |
| T-G18 | Slot taken (fake 400) → read → `SLOT_TAKEN` → master `SCHEDULING`; no retry. A 403 or 404 → window read → `REJECTED` with `GHL_SCOPE_MISSING` or `GHL_CONFIG_DRIFT`, appointment `FAILED`, `BOOKING_RESULT` failed, never `SCHEDULING`. Apply-then-500 and apply-then-409 → `UNKNOWN` at once, even though the slot then reads as gone; never `SLOT_TAKEN`, never a second POST |
| T-G19 | Two leads booking one calendar at once → their sends are serialized, and the younger of two overlapping picks gets the slot-hold refusal; a slot held by another lead's `UNKNOWN` booking is never sent, even when the fake's free slots still list it |
| T-G20 | Cancel by status; an ambiguous cancel is resolved by a read |
| T-G21–T-G22 | A raw-body signature verifies, one changed byte → 401, re-serialized only in probe mode; one `webhookId` twice → one row, and the hash dedupes without it (T-G22) |
| T-G23–T-G24 | Update before Create → one coalesced read; an unknown `locationId` on a non-install event → `IGNORED`, no tenant row touched, while an `INSTALL` for a new location, with or without `companyId`, reaches its `INSTALL` refresh (T-G24) |
| T-G25 | Time: America/Chicago on 2026-11-01 and 2027-03-14, a slot across the change, America/Indiana/Indianapolis |
| T-G26 | Cross-tenant suite (§19) |
| T-G27 | Redaction: planted client secret, access, refresh and PIT values never appear in logs, exceptions, ledger payloads or a backup scan |
| T-G28 | A testmarket lead against a production link is refused (X9) |
| T-G29 | Migration `0005_ghl` on PGlite and real Postgres, including every CHECK and unique index |
| T-G30 | Ledger: one test per §16.2 transition, plus the stale-attempt fence; a re-armed `REJECTED` booking key sends only after its reconcile-first read; `UNKNOWN` and `DIVERGED` refuse re-arm |
| T-G31 | Every v3 request builder emits `customFields[].fieldValue` and never `field_value` (contact and opportunity) |
| T-G32 | Opportunity create → fake 400 `OPPORTUNITY_NO_DUPLICATE` with `meta.existingId` → `ACKNOWLEDGED` → read-back → linked (`EXISTING_OURS` or `EXISTING_FOREIGN` with `managed = false`); the variant without `meta` is found through E-15; a duplicate pointing at a `won` opportunity is linked with `managed = false`; a 400 with any other message → plain `REJECTED` |
| T-G33 | Stale `UNINSTALL`: uninstall, reinstall, then the old delivery arrives again with a different hash → the confirming read succeeds → nothing revoked. The same at company level with an E-03 response whose items carry no `isInstalled` → the Company call succeeds → nothing revoked, no link paused. A real uninstall (401, then a rejected refresh or mint) → link `UNINSTALLED`, credential `REVOKED`. An `UNINSTALL` for a `PENDING_MAPPING` link → `UNINSTALLED` with no constraint error, and a reinstall landing between its confirming mint and its write (`install_generation + 1`) → rolled back, `STALE_UNINSTALL` |
| T-G34 | Entity refreshes: ten deliveries for one appointment → one `PENDING` row; a fresh delivery pulls a backed-off `PENDING` row's `available_at` to now; a delivery during `RUNNING` → one new `PENDING` row; the reaper returns an expired `RUNNING` row, supersedes it when a `PENDING` row exists, and returns only the newest of two expired `RUNNING` rows for one key; a failed read with a `PENDING` sibling → `SUPERSEDED`; a delivery that fails 5 times → `DEAD` and `GHL_WEBHOOK_DEAD` |
| T-G35 | Cancel takes `dealershipId`: a call with dealership A and B's external id finds no row and sends nothing |

### 22.2 Staging: a Dreidas-owned sandbox location
The research found no developer sandbox product in GHL's docs. Staging is therefore a GHL sub-account Dreidas
controls, named for example "Meta Lister Sandbox", linked with `environment = 'sandbox'`, holding a test calendar, a
test pipeline, the §8.2 custom fields and fake contacts only (`dreidas.test` emails, fictional numbers). It needs a GHL
account and, for mode B, an app registration (GD13, owner purchase). Each experiment writes
`00_COMMAND_CENTER/evidence/ghl/E<nn>.md` (date, version header, redacted request and response) and changes the claim's
status in Appendix A to "tested (sandbox)".

| ID | Question | Method | Settles |
|---|---|---|---|
| E01 | Which `Version` values does each endpoint accept? | each read endpoint with `v3`, `2021-07-28`, and `2021-04-15` for calendars | [AU07·D] [CA10·D] [CO02·D] |
| E02 | `/oauth/token` content type | form and JSON bodies | [AU14·D] |
| E03 | Refresh-token reuse; which pair survives a double success; refresh with and without `user_type` | refresh, reuse the old token; two refreshes at once, then use each resulting pair; refresh a Company and a Location credential with and without `user_type` | [AU18·I] [AU13·D], §4.3 double-success branch |
| E04 | Does the old access token work after a refresh? | call with it after refreshing | §4.3 |
| E05 | `state` round trip; redirect URI rules (private network, IP); what E-03's `isInstalled` flag and `restrictToUserLocations` do; does E-02 refuse a location without an install? After a real uninstall, location-level and agency-level: do the old tokens get 401, are the refresh and the mint rejected, and does E-03 then report `isInstalled: false`, omit the field or drop the item? (This sets `ghlInstalledFlagTrusted`, §14.4.) | install with `state`; register a LAN URI; call E-03 with `isInstalled` true, false and omitted, and `restrictToUserLocations` true and false, and compare `items[]`; mint for an uninstalled location; uninstall each way, then probe every read above | [AU10·D] [AU24·D] |
| E06 | A request without `Version` | omit the header on one GET | [AU05·D] |
| E07 | Live check of the documented contact create: what `firstName`/`lastName` store (and the display name GHL derives); `contact.id` present in a real 201; tags from the create body | create; record body and response | [CO13·D] [CO32·D] |
| E08 | Does create dedupe with "Allow Duplicate Contact" off? | create twice with one email | [CO13·D] [CO30·D] |
| E09 | `eq` on a text custom field; `key`-only writes | search and create | [CO08·D] [CO24·I] |
| E10 | Contact search settle time | create, poll the marker search, record the delay | [CO06·D] |
| E11 | Is the duplicate lookup consistent right after a create? | create, look up at once | [CO11·D] |
| E12 | Opportunity search on v3; stage shape; a long name (no limit is documented); `opportunity.id` present in a real 201 | read and create | [OP06·D] [OP14·D] [OP16·D] |
| E13 | Is an undocumented `source` on create accepted? | create with `source`, read back | [OP26·D] [OP32·I] |
| E14 | The live 400 body for a second opportunity of one contact in one pipeline: are `code: OPPORTUNITY_NO_DUPLICATE` and `meta.existingId` present (the `BadRequestDTO` schema shows neither), and what is the exact `message` text (pins `ghlOppDuplicateMatch`, §7.3 rule 3)? Does a won, lost or abandoned opportunity of the contact also block a create? With "Allow Multiple Opportunities per Contact" on, is a second create accepted? | create twice, with the setting off and then on; set the first to each closed status and create again | [OP34·D] [OP33·D] |
| E15 | Free-slots default zone; is our zone honoured? | omit and send `timezone` | [CA07·D] |
| E16 | Do free slots reflect appointments, blocked slots, cancellations, conflict calendars? | book, block, cancel, add a BUSY event | [CA32·D] [CA33·D] [CA35·D] [CA39·D] |
| E17 | Status and body when the slot is taken | fill the slot, create again | [CA12·D] [CA17·I] |
| E18 | Live check of the documented shapes: top-level `id` in the create response; `title` returned exactly as sent (marker intact) by get and list; the real type of `startTime`/`endTime` (typed `object`, examples are strings). Get and list answered 2026-11-14: `{appointment}` and `{events}`, times ISO with offset [CA41·LIVE] [CA42·LIVE]; the create response and the marker stay open | create, get, list | [CA12·D] [CA21·D] [CA23·D] |
| E19 | Is the event list read-after-write consistent? | create, list at once and after 1, 5, 30 s | §16.2 |
| E20 | Status values in responses (`active`, `completed`) | set and read each | [CA14·D] [CA34·I] |
| E21 | Does `toNotify: false` suppress the appointment webhooks? | create both ways with webhooks on | [CA18·D] |
| E22 | Does a cancelled status free the slot in free slots? | cancel, read free slots | [CA33·D] |
| E23 | Webhook envelope; signature encoding (base64 in the guide's sample); raw or re-serialized basis; is `X-WH-Signature` still sent? | capture real deliveries in probe mode | [WH02·D] [WH06·I] [WH13·I] [WH32·D] |
| E24 | Is `webhookId` stable across retries? | answer 500 once, compare | [WH11·I] |
| E25 | Which scope do the appointment events need? (No scope-table row lists them [AU26·D].) | subscribe with and without `calendars/events.readonly` | §2.4 |
| E26 | Rate headers present; a 429'd write applied nothing; a write with an expired or revoked token applied nothing (401) | burst past the limit, then a create; send a create with an expired token; read for both | [WH24·D] [WH23·D] [CO27·D] |
| E27 | Can PIT mode receive webhooks? | look for the setting; test | §2.1 |
| E28 | Agency PIT on sub-account endpoints (only if GD2 picks it) | `POST /contacts/` with an agency PIT | [AU39·D] |
| E29 | A staff contact merge, seen from our map | merge two marked contacts | §6 |
| E30 | With `address` alone (type documented to default to custom [CA40·D]), what are the stored address and type? Is `meetingLocationType: address` any better for staff? | create both ways, read back | §11.2 |

### 22.3 Live smoke checklist (owner-gated)
Runs against the pilot dealership's **production** GHL location with no buyer data. "Live" here means live GHL, not
live Marketplace: real buyer leads exist only after O02 opens.

Preconditions: GD1–GD8, GD14 and GD17 answered; O06 / decision 16 approved for the data in PV1; E01, E07, E12, E14,
E15–E19 and E26 passed in the sandbox; the owner's written go-ahead naming the date, location and calendar.
1. The mapping screen shows the right location name and timezone; the dealership confirms both.
2. Read-only: E-04, E-19, E-14, E-05 succeed; the free slots for the next 7 days match what staff see in the GHL UI.
3. Create one contact "Meta Lister Smoke Test" with the marker; staff see it with its tags and note.
4. Create one opportunity in the Meta Lister pipeline; staff see it in the `NEW` stage.
5. Book one appointment in a slot agreed with the dealership, `toNotify: false`; staff see it in the calendar; V1 says
   `CONFIRMED`.
6. Cancel it by status; the slot shows again in free slots.
7. Staff remove the test records by hand (we never delete).
8. Logs, exceptions and the secret scan are clean; every call is in `ghl_operations` and `audit_events`.
9. The results go into `M0_TEST_REPORT.md`-style evidence, and the owner signs off before `sync_enabled` is turned on.

---

## 23. Implementation sequence
Prerequisites from master §8: item 1 (exceptions, `0004`), item 4 (lead engine, `0003`) and item 5 (internal calendar
provider and booking pipeline). Each build step (B0–B15) is one branch and one PR, tests first, with
`PROJECT_STATE.md` and `BUILD_LOG.md` updated in the same branch (CLAUDE.md). R0 is a documentation pass, not a
build step.

| Step | PR | Contents | Migration | Tests | Gate |
|---|---|---|---|---|---|
| R0 | Re-fetch pass (before owner review) | Re-fetch every claim with a design consequence that this version did not re-fetch: at least every claim cited in the §1.4 endpoint table, §7, §11 and §15. Record the fetch date and a short verbatim quote per claim in Appendix A, and correct the spec where a page disagrees. Version 0.1 carried a wrong required-field claim (OP16), which is why this pass is required | none | — | none (docs only, no GHL access) |
| B0 | Redaction fix | `client_secret`, `*_secret`, camelCase token keys in `log.ts` | none | T-G27 (log part) | none |
| B1 | Types and fake GHL | `types.ts`, endpoint table, `keys.ts`, `test/tools/fake-ghl.ts` | none | T-G01, T-G02, T-G31 | none |
| B2 | Schema | §3, §4, §5, §7, §14, §15, §16 tables (with `ghl_lead_opportunities` and `ghl_entity_refreshes`), `ghl_oauth_sessions` (§2.2), the pair keys on `dealerships`, `leads`, `vehicles`, `listings` and `appointments`; `appointments` columns; exception kinds | `0005_ghl` | T-G29, schema part of T-G26 | master `0003`, `0004` merged |
| B3 | Credentials, PIT mode | encryption, PIT entry and rotation | none | T-G07, T-G27 | B2 (only the encryption code can start earlier) |
| B4 | Client and limiter | HTTP client, classification, rate buckets, breaker | none | T-G08, T-G09 | B2 for the buckets (classification and header parsing can start earlier) |
| B5 | Ledger | prepare (with re-arm), send, record, confirm, reapers, reconcile scheduler, operator resolve | none | T-G30 | B2 |
| B6 | Contacts | `ContactGateway`, local identity match, lookup fence | none | T-G10, T-G11, T-G12 | B5 |
| B7 | Opportunities | `OpportunityGateway`, shared opportunities, `OPPORTUNITY_NO_DUPLICATE` path, attribution fields | none | T-G13, T-G32 | B5 |
| B8a | Calendar: availability and time | free slots, local filter, slot ids, timezone rules | none | T-G14, T-G25 | B4 |
| B8b | Calendar: book, verify, cancel | §11, §12 V1, §13, `cancel(dealershipId, …)` | none | T-G15–T-G20, T-G28, T-G35 | B5, B6, B7 (§11.3 step 8 enqueues `OPPORTUNITY_STAGE`) |
| B8c | Calendar: sweeps and wiring | V2/V4 sweeps, wiring into master §2.7 | none | V2/V4 sweep tests, the master §2.7 booking tests with provider `ghl` | master item 5, B8b |
| B9 | Dashboard | mapping, bindings, PIT entry, drift status, `BOOKING_UNKNOWN` resolution | none | dashboard tests, T-G26 | B2 |
| B10 | Sandbox run, PIT mode | E01, E06–E20, E22, E26, E29, E30 (E28 only if GD2 picks an agency PIT) | none | evidence files | GD1, GD2, GD13 (owner: GHL access) |
| B11 | OAuth mode | install flow, Company to location, single-flight refresh, credential reaper | none | T-G04, T-G05, T-G06 | app registered (GD13) |
| B12 | Webhooks | receiver, verifier, processor, entity refreshes, confirmed uninstall | none | T-G21–T-G24, T-G33, T-G34 | a public host (GD9); B7 (the opportunity refresh is an E-16 read), B8b (the appointment refresh is a V3 read), B11 (uninstall checks use the OAuth refresh and mint) |
| B13 | Sandbox run, OAuth and webhooks | E02–E05, E21, E23–E25, E27 | none | evidence files | B11, B12 |
| B14 | Live smoke | §22.3 | none | checklist evidence | owner go-ahead |
| B15 | Real leads | `sync_enabled` per dealership | none | — | O02, O06 / decision 16, owner |
Steps B0–B9 need no GHL access, and all of them can be tested on the fake server. They cannot all be **built now**.
B2's migration is gated on master `0003` and `0004`, which are still unmerged. At `2085efe` the repo has no
`appointments` table (REPO `src/cloud/migrations/0001_init.ts`, `0002_enrollment.ts`), and `ghl_operations` and the
§12.3 columns reference it. B3–B9 depend on B2's schema. Only B0, B1, and the schema-free parts of B3 (encryption and
additional data) and B4 (classification, header parsing, the limiter's arithmetic against an in-memory store) can
start today.

---

## 24. Open owner decisions

| ID | Decision | Options | Recommendation |
|---|---|---|---|
| GD1 | Whose GHL account holds the dealership data | A: a Dreidas-operated agency with one sub-account per dealership. B: the dealership's own GHL, connected by OAuth install. C: both | **A for the pilot** ("operator-controlled", D12); B supported later through mode B. It decides who pays GHL and who owns the CRM data, so it is the owner's |
| GD2 | Auth mode for the pilot | A: sub-account PIT. B: Marketplace app with OAuth | **A** for one location (no app setup, no refresh logic); **B** before the second dealership or before webhooks |
| GD3 | Locations per dealership | one each; shared | **One each** (§3.1); shared is not supported |
| GD4 | Buyer data sent to GHL | minimal (name, references, vehicle); plus phone and email when the buyer gives them; plus message excerpts | **Minimal plus phone and email when given; no message text.** Needs O06 / decision 16 first |
| GD5 | When a lead becomes a GHL contact | `NEW`; `ENGAGED` (buyer replied to us); `BOOKING` | **`ENGAGED`**, per dealership: keeps one-message and spam threads out of the CRM and still shows staff a lead before booking |
| GD6 | Pipeline, stages and Lead Source Report | a dedicated "Meta Lister – Marketplace" pipeline with New, Engaged, Test drive booked, Showed; or the dealer's existing pipeline; plus whether to try writing `source` (E13) | **Dedicated pipeline**, forward-only moves, staff changes win; `source` only if E13 shows it works |
| GD7 | `toNotify` and the location's automations | `false`; `true` | **`false` until the location's workflows are reviewed** for buyer-facing messages and booking links (D12); then `true` so staff get their usual notifications |
| GD8 | Calendar model | one round-robin test-drive calendar per dealership; the listing salesperson's personal calendar | **Round robin per dealership** for the pilot; per-salesperson later |
| GD9 | Webhooks need a host GHL can reach; the pilot cloud is on the owner's network (D20) | polling only in the pilot; a hosted cloud now | **Polling only in the pilot**; webhooks with the hosted cloud (later, D20) |
| GD10 | The `[ML-xxxxxx]` marker in appointment titles, visible to staff | title and description; description only | **Title and description.** Get and list both document `title` as required and `description` as optional [CA21·D] [CA23·D], so the title is the reliable place. Description only would rest on an optional field |
| GD11 | GHL records when Dreidas data is deleted | leave them; delete them | **Leave them** (the dealership's CRM, G3); Dreidas stops syncing and tells the dealership |
| GD12 | Opportunity outcomes (won, lost) | never written by us; set lost when the vehicle sells to someone else | **Never in v1**; staff own outcomes; closed-loop outcomes are a later feature |
| GD13 | GHL subscription for the sandbox location and the app registration | one sandbox sub-account in the same agency as production; a separate agency | **A dedicated sandbox sub-account** in the agency of GD1 (a purchase: owner only) |
| GD14 | Appointment status on create | `confirmed`; `new` (dealership confirms by hand) | **`confirmed`**: we book only after the buyer agreed in chat, and V1 reads it back; with `new` the buyer message must say "requested", not "booked" |
| GD15 | Does a verified GHL appointment count toward a billable qualified lead (O04) | A: a verified booking (V1 `CONFIRMED`). B: a kept appointment, i.e. GHL status `showed` or `completed` read by V4. C: a manual mark by dealership staff in the Dreidas dashboard. D: a combination, e.g. A counts and C can reverse it | **Defer to O04.** v1 records the evidence for all of them: the ledger rows, V1 and V4 statuses (§8.3, §12) and audit events. A billing rule can then be chosen without a data migration |
| GD16 | How times are written to buyers | dealership local time with zone abbreviation; the buyer's zone | **Dealership local time with abbreviation** (the buyer's zone is unknown; the test drive is at the dealership) |
| GD17 | One GHL opportunity per buyer, or per vehicle the buyer asks about | A: one per contact per pipeline, shared by that buyer's leads (works with GHL's default). B: one per lead, which needs the location's "Allow Multiple Opportunities per Contact" turned on [OP33·D] and E14 | **A in v1** (§7.3 rule 1): GHL's default allows only one opportunity per contact per pipeline [OP34·D], and A needs no location setting. B changes the operation key and `ghl_opportunities` uniqueness, so it is a later migration if the dealership wants per-vehicle reporting |

---

## Appendix A. Claim register
From the research pass of 2026-11-11, condensed. Status is the research's: **documented** (read on an official
HighLevel page, not tested), **inferred** (reasoning from documented text), **unverified** (silent, unreadable or
contradictory docs). Rows marked **LIVE-verified** were also observed against the real GHL API on the pilot
location, on the date given (OP35). The research's notes on its own method: marketplace quotes were checked against raw downloaded
`.md` pages for opportunities; some calendar and help-center quotes came through a summarizing fetch and should be
spot-checked before external citation; HighLevel's GitHub scope table was last committed 2025-05-04 and may lag v3.

**Version 0.2 re-fetch.** Rows marked "re-fetched 2026-11-11" were read again for this version, on that date, from
the URL in the row. Their claim text carries a short verbatim quote. The fetch tool summarizes pages and allows
quotes of at most about 125 characters, so longer passages are paraphrased, and step R0 (§23) treats them like
the other rows. OP16 was wrong in version 0.1 ("Create requires … contactId"); the corrected row is below. The
reviewer of version 0.1 also spot-checked these rows against their pages and found them matching. They were not
re-fetched for version 0.2 and stay in R0's scope: AU03, AU05, AU09, AU11, AU15–AU17, AU29, AU35–AU38,
AU40, AU41, WH01–WH03, WH07, WH09, WH10, WH19, WH21–WH27, CA05–CA09, CA11, CA14–CA16, CA18, CA19, CA22, CA33, CO03,
CO04, CO06–CO09, CO11, CO12, CO14, CO15, CO20, OP06, OP07.

| ID | Claim | Status | URL |
|---|---|---|---|
| AU01 | API v2 requests go to `https://services.leadconnectorhq.com`; it appears in every official example but is never labelled "base URL" | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU02 | The version is set per request in the `Version` header; named versions (v3, v4) start with v3 | documented | https://marketplace.gohighlevel.com/docs/Versioning |
| AU03 | Versions v3 (2026-06-11), 2023-02-21, 2021-07-28, 2021-04-15 and legacy, all "Supported Until: TBD"; each endpoint page sets its accepted values | documented | https://marketplace.gohighlevel.com/docs/Versioning |
| AU04 | 2021-07-28 reference pages say that version's docs are no longer actively maintained | documented | https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/oauth/get-location-access-token/ |
| AU05 | A superseded version gets only critical fixes; a retired version's header is rejected; behaviour without the header is not stated | documented | https://marketplace.gohighlevel.com/docs/Versioning |
| AU06 | The help center says to use the version each endpoint's docs specify | documented | https://help.gohighlevel.com/support/solutions/articles/155000008488-highlevel-api-migration-guide-how-to-move-to-private-integrations |
| AU07 | v3 pages for `POST /contacts` (contacts.write) and `POST /conversations/messages` list only v3, Sub-Account token, OAuth or PIT; live acceptance of both values is untested | documented | https://marketplace.gohighlevel.com/docs/ghl/conversations/send-a-new-message/ |
| AU08 | The docs index: never mix endpoints or schemas of different versions in one integration; the date-based versions share schemas | documented | https://marketplace.gohighlevel.com/docs/llms.txt |
| AU09 | Marketplace apps on v2 use the OAuth 2.0 Authorization Code grant | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU10 | GitHub docs give the `chooselocation` authorization URL template (white-label host, `loginWindowOpenMode=self`); the live page says to copy the Installation URL from Advanced Settings > Auth | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/docs/oauth/Authorization.md |
| AU11 | After consent the browser is redirected with the code in the `code` query parameter | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU12 | `POST /oauth/token` serves both the code exchange and refresh | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU13 | v3 `/oauth/token`: Version v3; form-urlencoded; client_id, client_secret, grant_type required; code or refresh_token by grant; redirect_uri optional; client_credentials listed, unexplained. `user_type` is optional, enum Company or Location: "The type of token to be requested"; the page does not say when it is needed, on refresh or otherwise | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/oauth/get-access-token/ |
| AU14 | The docs disagree on the `/oauth/token` content type. The v3 reference pages for `/oauth/token` and `/oauth/location-token` list only `application/x-www-form-urlencoded` (AU13, AU23). The OAuth 2.0 overview page's code-exchange curl example sends `"Content-Type: application/json"` with a JSON body, while its refresh example sends `'Content-Type: application/x-www-form-urlencoded'`. We follow the reference pages (E02) | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html and https://marketplace.gohighlevel.com/docs/ghl/oauth/get-access-token/ |
| AU15 | Access tokens expire after 86,399 s; some samples show 86400, so use each response's `expires_in` | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU16 | A refresh token is valid for up to a year or until used | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU17 | Refresh tokens rotate: the used one becomes invalid and the response carries a new one | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU18 | No reuse grace period or concurrent-refresh behaviour is documented; serialize refresh per install and store the new pair atomically | inferred | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU19 | FAQ: on an expired token, refresh, save both new tokens, retry | documented | https://marketplace.gohighlevel.com/docs/oauth/Faqs/index.html |
| AU20 | Token response fields include access_token, token_type, expires_in, refresh_token, scope, userType, locationId (location tokens), companyId, approvedLocations, userId, planId, isBulkInstallation | documented | https://marketplace.gohighlevel.com/docs/ghl/oauth/get-access-token/ |
| AU21 | Company (Agency) tokens run agency APIs; Location tokens run sub-account APIs such as Create Contact | documented | https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0/index.html |
| AU22 | 2021-07-28 `POST /oauth/locationToken`: agency Bearer token, oauth.write, companyId and locationId required; response includes a refresh token for that location | documented | https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/oauth/get-location-access-token/ |
| AU23 | v3 `POST /oauth/location-token` (kebab-case), Version v3, `oauth.write`, "Agency Token", `companyId` and `locationId` required; the only request content type listed is `application/x-www-form-urlencoded` | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/oauth/get-location-access-token/ |
| AU24 | v3 `GET /oauth/installed-locations`: Agency token, oauth.readonly, companyId and appId required, pageSize 1–100 with pageToken; 2021-07-28 path `/oauth/installedLocations`. Optional `isInstalled`: "Filters out location which are installed for specified app under the specified company". Optional `restrictToUserLocations`: "When true, restricts the list to locations the current user has access to (for restricted agency admins and account admins)"; the rest of that description (paraphrased by the fetch tool) says that false or omitted applies no user filter to the installed list, while the `isInstalled=false` list stays user-filtered when it is omitted. The response is `items[]` (required `_id`, `name`, `address`; optional `isInstalled`: "Check if the requested app is installed for following location", `versionId`, `installedAt`) and `pagination` (`hasNextPage`, `nextPageToken`) | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/oauth/get-installed-location/ |
| AU25 | The GitHub scope table marks contacts, opportunities, calendars, calendars/events and conversations scopes Sub-Account; last committed 2025-05-04, may lag | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/docs/oauth/Scopes.md |
| AU26 | The GitHub scope table maps webhook events to read scopes: `contacts.readonly` lists ContactCreate, ContactDelete, ContactDndUpdate, ContactTagUpdate, NoteCreate, NoteDelete, TaskCreate, TaskDelete; `opportunities.readonly` lists OpportunityCreate, OpportunityDelete, OpportunityStageUpdate, OpportunityStatusUpdate, OpportunityMonetaryValueUpdate. No row lists an `Appointment*` event. The OAuth FAQ (https://marketplace.gohighlevel.com/docs/oauth/Faqs/index.html) maps no scopes to events; it says only "add the scope needed for the webhook event under the scopes section". (Version 0.1 cited the FAQ for the mapping, which was wrong.) | documented, re-fetched 2026-11-11 | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/docs/oauth/Scopes.md |
| AU27 | locations.readonly is Sub-Account and Agency; oauth.readonly and oauth.write are Agency only | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/docs/oauth/Scopes.md |
| AU28 | Scopes change only in a draft version; webhook URL and events change at any time | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide/ |
| AU29 | The target user cannot change once set; bulk install is mandatory Yes for new apps | documented | https://marketplace.gohighlevel.com/docs/oauth/AppDistribution/index.html |
| AU30 | For a Sub-account-target app, the install table gives `"userType" : "Location"` both for "Sub-account user installs the app" and for "Agency user installs the app" with `"isBulkInstallation" : false`. Only the bulk install ("[NEW and RECOMMENDED] Agency user installs the app", `"isBulkInstallation" : true`) gives `"userType" : "Company"`, followed by "Get Location Token using Agency Token" per location; listen to AppInstall | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/oauth/AppDistribution/index.html |
| AU31 | The AppDistribution and TargetUserSubAccount pages conflict for an edge case; branch on `userType` | inferred | https://marketplace.gohighlevel.com/docs/Authorization/TargetUserSubAccount/index.html |
| AU32 | INSTALL webhook fields (type, appId, companyId, locationId, userId, planId, trial, isWhitelabelCompany, whitelabelDetails, companyName); "In case of app installation via future locations, you may not get these fields" (userId and companyId). The agency-level example carries no `locationId` | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/webhook/AppInstall/index.html |
| AU33 | App Install is subscribed by default once a webhook URL is set; its locationId plus the agency token gives a location token | documented | https://marketplace.gohighlevel.com/docs/Authorization/TargetUserSubAccount/index.html |
| AU34 | UNINSTALL fields: type, appId, companyId, locationId, and no `webhookId` or timestamp in the schema; the example "For Location Level App Uninstall" carries locationId only, the one "For Agency Level App Uninstall" companyId only | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/webhook/AppUninstall/index.html |
| AU35 | PITs are static, change only by rotation in the UI, go in the Authorization header; portal samples use Bearer, help samples omit it | documented | https://marketplace.gohighlevel.com/docs/Authorization/PrivateIntegrationsToken/ |
| AU36 | PITs exist at agency and sub-account level, scoped, scopes editable without a new token, up to 20 per level | documented | https://help.gohighlevel.com/support/solutions/articles/155000003054-private-integrations-everything-you-need-to-know |
| AU37 | Rotate PITs every 90 days; "expire later" gives a 7-day overlap; "expire now" for compromise; shown once | documented | https://help.gohighlevel.com/support/solutions/articles/155000003054-private-integrations-everything-you-need-to-know |
| AU38 | Agency admins can create PITs by default; restrictable per user; may need enabling in Labs | documented | https://help.gohighlevel.com/support/solutions/articles/155000003054-private-integrations-everything-you-need-to-know |
| AU39 | An agency PIT is shown reading `GET /locations/:id`, not calling sub-account-only endpoints | documented | https://help.gohighlevel.com/support/solutions/articles/155000003054-private-integrations-everything-you-need-to-know |
| AU40 | API v1 reached end of support on 2025-12-31 | documented | https://help.gohighlevel.com/support/solutions/articles/155000008488-highlevel-api-migration-guide-how-to-move-to-private-integrations |
| AU41 | New v1 API keys cannot be created; unused ones may expire after 90 days | documented | https://help.gohighlevel.com/support/solutions/articles/155000003054-private-integrations-everything-you-need-to-know |
| AU42 | Account-type GHL users reach only the sub-accounts assigned to them | documented | https://help.gohighlevel.com/support/solutions/articles/155000002543-how-to-manage-agency-user-roles-and-permissions-in-highlevel |
| AU43 | A per-dealership integration fits a Sub-Account-target app keyed by location; a pilot could use a sub-account PIT; refresh tokens in Postgres behind a per-install lock; one limiter per install or PIT | inferred | https://marketplace.gohighlevel.com/docs/oauth/AppDistribution/index.html |
| CO01 | `GET /contacts/{contactId}`, contacts.readonly, Sub-Account OAuth or PIT; 200, 400, 401, 422 | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/get-contact.md |
| CO02 | Current contacts reference pages list only v3, a real header value | documented | https://marketplace.gohighlevel.com/docs/Versioning/index.html |
| CO03 | HighLevel's PIT example creates a contact with `Version: 2021-07-28` | documented | https://marketplace.gohighlevel.com/docs/Authorization/PrivateIntegrationsToken/ |
| CO04 | `POST /contacts/search`: locationId and pageLimit (max 500) required; query max 75 characters against searchable fields; filters, sort, searchAfter | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced.md |
| CO06 | Filters are ANDed; the index is eventually consistent, results lag a few seconds | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced.md |
| CO07 | The email filter supports eq, not_eq, exists, not_exists; the phone filter needs the country code | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced.md |
| CO08 | Search filters on tags and on `customFields.{customFieldId}` (the example uses contains) | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced.md |
| CO09 | Incremental sync by dateUpdated with overlapping windows; deleted contacts are not returned, so deletions come from webhooks | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/search-contacts-advanced.md |
| CO11 | `GET /contacts/search/duplicate` with locationId, number, email (URL-encoded); duplicates off uses the global identifier, on checks email then phone | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/get-duplicate-contact.md |
| CO12 | The duplicate lookup returns `{contact, matchingField}`, contact null when none; an email match is reported as `contactId` | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/get-duplicate-contact.md |
| CO13 | `POST /contacts/`, contacts.write, 201; only locationId required; the page does not mention the duplicate setting | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/create-contact.md |
| CO14 | With email (or phone) uniqueness on, a create or update with a taken value fails 400 and saves nothing | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/create-contact.md |
| CO15 | `PUT /contacts/{contactId}` has no required fields; include the current primary when sending additional emails or phones | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/update-contact.md |
| CO16 | `POST /contacts/upsert` follows the location's "Allow Duplicate Contact" setting | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO17 | Upsert with email matching one contact and phone another updates the first in the configured sequence | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO18 | `createNewIfDuplicateAllowed` creates without a duplicate check only when duplicates are allowed | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO19 | The upsert response returns `new`, `contact`, `traceId` | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO20 | Tags passed on update or upsert overwrite all tags; use the tag endpoints | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/update-contact.md |
| CO21 | `POST /contacts/{contactId}/tags` (201) and `DELETE` (200) with required `{tags: string[]}` | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/remove-tags.md |
| CO22 | `GET` and `POST /contacts/{contactId}/notes`; body is required | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/create-note.md |
| CO23 | customFields items take id or key plus fieldValue (field_value deprecated) | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO24 | The schemas require `id` though the text allows `key`; key-only is untested | inferred | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO25 | `GET /locations/{locationId}/customFields?model=…` (contact, opportunity, all), locations/customFields.readonly; id, name, fieldKey (e.g. contact.pincode), dataType; URL, USER, TIME, DATE_TIME, RICH_TEXT are Labs-only | documented | https://marketplace.gohighlevel.com/docs/ghl/locations/get-custom-fields.md |
| CO26 | dndSettings per channel with status active, inactive or permanent | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO27 | Error bodies: 400 `{statusCode, message}`; 401 "Invalid token: access token is invalid"; 422 with `message: string[]` | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO28 | Contacts pages list no 409 or 429; limits are global; detect a 429 by status, not body text | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits/ |
| CO29 | The dedupe setting is under Settings > Business Profile > Contact Deduplication Preferences; primary Email (default) or Phone, optional secondary as fallback | documented | https://help.gohighlevel.com/support/solutions/articles/48001181714-allow-duplicate-contacts |
| CO30 | The help article scopes the setting to Zapier, forms, Facebook, Instagram, not CSV, and does not mention the API | documented | https://help.gohighlevel.com/support/solutions/articles/48001181714-allow-duplicate-contacts |
| CO31 | Upsert is not an idempotency key; keep our own dedupe and look up before any retry | inferred | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| CO32 | Create Contact (v3): `firstName` ("First name of the contact"), `lastName` ("Last name of the contact") and `name` ("Full name of the contact") are optional nullable strings; `tags` is accepted ("List of tags to assign to the contact."); the 201 "Successful response" wraps the contact in `contact`, id at `contact.id` ("Unique identifier of the contact"); the response schema has no required array | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/contacts/create-contact.md |
| OP01 | Each opportunities page states its own version enum: v3 on undated pages, 2021-07-28 on dated ones | documented | https://marketplace.gohighlevel.com/docs/Versioning.md |
| OP02 | Current docs list 16 opportunities endpoints: the GitHub JSON's 12 (lost-reason, GET and POST search, pipelines list, GET/PUT/DELETE by id, status, upsert, create, followers) plus pipeline CRUD; the GitHub JSON is stale | documented | https://marketplace.gohighlevel.com/docs/llms/v3/llms.txt |
| OP03 | Read endpoints need opportunities.readonly, writes opportunities.write; Sub-Account OAuth or PIT | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/search-opportunity.md |
| OP04 | Single-pipeline endpoints need pipelines.readonly, pipelines.create, pipelines.write; the pipelines list stays opportunities.readonly | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-pipeline.md |
| OP05 | Deleting a pipeline deletes all its opportunities irreversibly; updating one replaces its stages array | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/delete-pipeline.md |
| OP06 | Search parameters are snake_case on 2021-07-28 and camelCase on v3 (locationId, pipelineId, pipelineStageId, contactId, assignedTo) | documented; LIVE-verified 2026-11-13 for locationId, pipelineId, contactId and limit (OP35) | https://marketplace.gohighlevel.com/docs/Changelog.md |
| OP07 | `GET /opportunities/search` filters (q, status, campaignId, dates, order); page or startAfter/startAfterId cursors; limit default 20, max 100 | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/search-opportunity.md |
| OP09 | `POST /opportunities/search` marks six body fields required; its filter syntax is only in an unreadable ClickUp page | unverified | https://marketplace.gohighlevel.com/docs/ghl/opportunities/search-opportunities-advanced.md |
| OP10 | Opportunity status enum: open, won, lost, abandoned, all | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-opportunity-status.md |
| OP11 | `all` is a search filter value; writes use the other four | inferred | https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-opportunity-status.md |
| OP12 | `PUT /opportunities/{id}/status` takes status and optional lostReasonId; `GET /opportunities/lost-reason` lists reasons | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-lost-reason.md |
| OP13 | `GET /opportunities/pipelines?locationId` returns pipelines with id, name, stages and display fields | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-pipelines.md |
| OP14 | No response schema defines a stage object | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-pipeline.md |
| OP15 | Stages are managed through the full stages array; stage ids are UUID strings | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-pipeline.md |
| OP16 | Create requires only pipelineId, locationId, name and status: `"required": ["pipelineId","locationId","name","status"]` on both the v3 and the 2021-07-28 page. `contactId` is optional: "`contactId` is optional." and "Optional: an opportunity can be created without a contact." Optional fields include contactId, pipelineStageId, monetaryValue, assignedTo, forecast fields and customFields. No length limit is given for `name` ("Name of the opportunity"). Responses: 201, 400, 401, 422. (Version 0.1 wrongly listed contactId as required.) | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-opportunity.md and https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/opportunities/create-opportunity.md |
| OP17 | The 201 response holds `opportunity` ("The created or retrieved opportunity object"), id at `opportunity.id` ("Unique identifier of the opportunity"); the opportunity nests a contact object, "Absent/null for contactless opportunities." | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-opportunity.md |
| OP18 | monetaryValue is a number in create, update and responses; the upsert DTO types it as object | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/upsert-opportunity.md |
| OP19 | The assigned user is `assignedTo`, a user id | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-opportunity.md |
| OP20 | `PUT /opportunities/{id}` has no required fields and no contactId or source | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-opportunity.md |
| OP21 | Upsert requires pipelineId, locationId, followers, isRemoveAllFollowers, followersActionType; has no contactId, customFields or source; matching is undocumented; returns `new` | documented | https://marketplace.gohighlevel.com/docs/2021-07-28/ghl/opportunities/upsert-opportunity.md |
| OP22 | Search by contactId and pipelineId, then create or update by id; do not rely on upsert | inferred | https://marketplace.gohighlevel.com/docs/ghl/opportunities/upsert-opportunity.md |
| OP23 | v3 customFields items use `fieldValue` ("Custom field values to set, each with `fieldValue`."); "`field_value` is the 2021-07-28 name and is ignored in v3", so it is ignored silently, not rejected. The 2021-07-28 page marks `field_value` deprecated: "Value of the custom field (use fieldValue in v3)" | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-opportunity.md |
| OP24 | Opportunity field definitions come from `GET /locations/{locationId}/customFields?model=opportunity` | documented | https://marketplace.gohighlevel.com/docs/ghl/locations/get-custom-fields.md |
| OP25 | In the UI, opportunity fields are created with Object = Opportunity; File Upload and Signature cannot be filtered | documented | https://help.gohighlevel.com/support/solutions/articles/155000000521-how-to-use-custom-fields-for-opportunities |
| OP26 | Responses include `source`, but no request schema accepts it | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-opportunity.md |
| OP27 | Get Opportunity also returns isAttribute, internalSource, externalObjectId, externalImportMetaData, sub-structures undocumented | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-opportunity.md |
| OP28 | No attributions array or UTM fields; campaignId is the closest filter | documented | https://marketplace.gohighlevel.com/docs/ghl/opportunities/search-opportunity.md |
| OP29 | Opportunity Source can be set by the Create Opportunity workflow action; its duplicate toggle dedupes by contact id | documented | https://help.gohighlevel.com/support/solutions/articles/155000004752-workflow-action-create-opportunity |
| OP30 | The Lead Source Report groups and counts opportunities by Opportunity Source; empty source shows under N/A | documented | https://help.gohighlevel.com/support/solutions/articles/155000009036-lead-source-report-see-leads-status-and-value-by-source |
| OP31 | Opportunity webhook payloads carry type, locationId, id, assignedTo, contactId, monetaryValue, name, pipelineId, pipelineStageId, source, status, dateAdded | documented | https://marketplace.gohighlevel.com/docs/webhook/OpportunityCreate.md |
| OP32 | Attribute with a dedicated opportunity custom field; whether an undocumented `source` is accepted needs a sandbox test | inferred | https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-opportunity.md |
| OP33 | The UI setting is "Allow Multiple Opportunities per Contact" under Sub-Account Settings → Objects → Opportunities; on, it "Allows more Than One Opportunity per contact in the same pipeline"; off, new duplicates in the same pipeline are blocked (article modified 2025-09-01). No API that reads it was found | documented, re-fetched 2026-11-11 | https://help.gohighlevel.com/support/solutions/articles/48001066144-multiple-opportunities-for-the-same-person-in-the-same-pipeline |
| OP35 | LIVE GHL, pilot location, Version v3, 2026-11-13 (task ghl-7): E-15 `GET /opportunities/search` with `locationId`, `pipelineId`, `contactId` and `limit` answers 200 `{opportunities, meta, traceId}`; `locationId` with `limit` alone answers 200. With `location_id`, `pipeline_id`, `contact_id` and `limit` it answers 422 with `message` `["property location_id should not exist", "property pipeline_id should not exist", "property contact_id should not exist", "locationId must be a string", "locationId should not be empty"]`; `locationId` with `pipeline_id` and `contact_id` answers 422 `["property pipeline_id should not exist", "property contact_id should not exist"]`. So v3 refuses snake_case names on this endpoint rather than ignoring them. The fake GHL now does the same for E-15 (`test/tools/fake-ghl.ts`); whether other endpoints refuse unknown names is unverified | LIVE-verified 2026-11-13 | operator session against `services.leadconnectorhq.com` (no URL: an observed outcome) |
| OP34 | "Unless the location allows duplicate opportunities (`allowDuplicateOpportunity`)," "a contact can have only one opportunity per pipeline." "Creating a second opportunity for the same contact in the same pipeline returns 400 with `code: OPPORTUNITY_NO_DUPLICATE`" "and the existing opportunity id in `meta.existingId`." "Opportunities without a contact are never treated as duplicates." This is stated in the endpoint text only: the `BadRequestDTO` schema lists just `statusCode` and `message` | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-opportunity.md (the same text is on the 2021-07-28 page) |
| CA01 | `GET /calendars` with required locationId, optional groupId and showDrafted; calendars.readonly | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-calendars/index.html |
| CA02 | calendarType: round_robin, event, class_booking, collective, service_booking, personal | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-calendar/ |
| CA03 | Round robin, collective, class and service calendars require team members; a personal calendar has exactly one | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-calendar/ |
| CA04 | Round-robin eventType: RoundRobin_OptimizeForAvailability or RoundRobin_OptimizeForEqualDistribution | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-calendar/ |
| CA05 | `GET /calendars/{calendarId}/free-slots`, calendars.readonly, Sub-Account token, OAuth or PIT | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-slots |
| CA06 | startDate and endDate are required epoch ms, the range is at most 31 days, endDate is exclusive | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-slots |
| CA07 | Optional `timezone` sets the zone of the returned slots | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-slots |
| CA08 | Optional userId and userIds; duration must match an active durationOptions value, else the default | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-slots |
| CA09 | The response is keyed by YYYY-MM-DD; each date has a slots array of ISO 8601 strings with offset; empty dates are left out | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-slots |
| CA10 | Marketplace calendar pages list only v3; the GitHub OpenAPI file lists only 2021-04-15 for free slots and appointments | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/calendars.json |
| CA11 | `POST /calendars/events/appointments`, calendars/events.write; calendarId, locationId, contactId, startTime required; endTime, title, meeting fields, appointmentStatus, assignedUserId, description, address, ignoreDateRange, toNotify, ignoreFreeSlotValidation, rrule optional | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA12 | The marketplace create page lists only "200" "Successful response", but gives a response schema whose fields include `id` (string, required, example `0TkCdp9PfvLeWKYRRvIz`) at the top level, with `calendarId`, `locationId`, `contactId`, `dateAdded`, `dateUpdated` also required (marketplace page re-fetched 2026-11-11). The OpenAPI file adds 400 and 401 (not re-fetched); no conflict code is documented | documented, marketplace part re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment and https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/calendars.json |
| CA13 | Appointment start and end are ISO 8601 with offset (update page examples) | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/edit-appointment |
| CA14 | appointmentStatus: eight values on the marketplace pages, six in the OpenAPI file; accept unknown strings | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA15 | `ignoreDateRange: true` skips minimum notice and the booking window | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA16 | `ignoreFreeSlotValidation: true` skips slot validation | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA17 | Default slot validation is the API's double-booking guard; the conflict error is undocumented | inferred | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA18 | `toNotify` defaults to true; false means automations do not run | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA19 | `rrule` (RFC 5545) is applied only with ignoreFreeSlotValidation | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/edit-appointment |
| CA20 | `PUT /calendars/events/appointments/{eventId}` has no required body fields; no separate reschedule endpoint was found | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/edit-appointment |
| CA21 | `GET /calendars/events/appointments/{eventId}`, calendars/events.readonly; the body is `event`, with `id` ("Event Id or Instance id for a recurring event"), `title` ("Calendar Event title", required), `description` (optional), `calendarId`, `contactId`, `appointmentStatus`, `assignedUserId`, `users`, `startTime`, `endTime` (required; typed object, string examples), and optional `deleted`, `masterEventId`, `rescheduledAt` ("Only present for rescheduled appointments."); only 200 documented | documented, re-fetched 2026-11-11; the `event` wrapper is contradicted by LIVE GHL (CA41, 2026-11-14) | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-appointment |
| CA22 | `DELETE /calendars/events/{eventId}` returns 201 with `{succeeded}` | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/delete-event |
| CA23 | `GET /calendars/events` needs locationId, startTime and endTime ("Start Time (in millis)"), and one of userId, calendarId, groupId ("Either of calendarId, userId or groupId is required"). It returns `events[]` whose required fields include `id`, `title` ("Calendar Event title"), `calendarId`, `contactId`, `startTime`, `endTime` and `appointmentStatus`; the full required list also has `locationId`, `groupId`, `assignedUserId`, `users`, `dateAdded` and `dateUpdated`. Optional: `description`, `deleted`, `address`, `notes`, `isRecurring`, `rrule`, `assignedResources`, `createdBy`, `masterEventId`, `rescheduledAt`. Nothing is said about consistency or delay | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-calendar-events |
| CA24 | `POST /calendars/events/block-slots`: calendarId or assignedUserId, not both; the page marks calendarId required, a contradiction | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-block-slot/index.html |
| CA25 | `GET /calendars/blocked-slots` takes the same query as the event list | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/get-blocked-slots/ |
| CA26 | appoinmentPerSlot caps bookings per slot; two daily-limit fields of unclear precedence exist | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-calendar/ |
| CA27 | Calendar settings include allowBookingAfter, allowBookingFor, slotDuration, slotInterval, slotBuffer, preBuffer; openHours is legacy | documented | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-calendar/ |
| CA28 | The calendar object has no timezone; Schedules carry an IANA timezone | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/calendars.json |
| CA29 | The schedule timezone pattern would reject three-part IANA zones if enforced | inferred | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/calendars.json |
| CA30 | `GET /locations/{locationId}` returns location.timezone, example America/Chicago, undescribed | documented | https://marketplace.gohighlevel.com/docs/ghl/locations/get-location |
| CA31 | "Disable Contact Timezone" makes the widget book in the location's timezone | documented | https://help.gohighlevel.com/support/solutions/articles/48000982200-disable-contact-timezone-how-to-remove-ability-to-adjust-timezones-when-scheduling |
| CA32 | Conflict calendars block availability only for BUSY events (UI booking) | documented | https://help.gohighlevel.com/support/solutions/articles/155000002374-setting-up-linked-calendars-conflict-calendars |
| CA33 | Pending and Active hold the slot; Completed and No Show free it and stay; Cancelled and Invalid free it and are removed; API support "soon" | documented | https://help.gohighlevel.com/support/solutions/articles/155000009258-how-to-create-and-manage-custom-appointment-statuses |
| CA34 | The API values active and completed probably match the help article's Active and Completed | inferred | https://help.gohighlevel.com/support/solutions/articles/155000009258-how-to-create-and-manage-custom-appointment-statuses |
| CA35 | Blocked time affects only new bookings; existing appointments stay | documented | https://help.gohighlevel.com/support/solutions/articles/48001209829-manually-booking-calendar-appointments |
| CA36 | No idempotency field or Idempotency-Key header exists for appointment create | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/calendars.json |
| CA37 | AppointmentCreate payload: type, locationId, appointment (id, calendarId, contactId, status, assignedUserId, title, start, end, …); Update and Delete pages not read | documented | https://marketplace.gohighlevel.com/docs/webhook/AppointmentCreate/index.html |
| CA38 | Race-safe flow: free slots with a timezone, create with validation, reconcile an unknown outcome by `GET /calendars/events` before any retry | inferred | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA39 | The OpenAPI file has `lookBusyConfig`; the free-slots page does not mention look-busy | documented | https://raw.githubusercontent.com/GoHighLevel/highlevel-api-docs/main/apps/calendars.json |
| CA40 | Create appointment, `meetingLocationType` (custom, zoom, gmeet, phone, address, ms_teams, google): "If `address` is provided in the request body, the `meetingLocationType` defaults to **custom**." The request `address` field ("Appointment Address", example `Zoom`) has no description | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment |
| CA41 | LIVE GHL, pilot location, 2026-11-14 (Stage 3, task ghl-8): E-23 `GET /calendars/events/appointments/{id}` answers 200 `{appointment: {id, calendarId, locationId, contactId, title, startTime, endTime, appointmentStatus, appoinmentStatus, statusId, state, address, notes, description, assignedResources, isRecurring, createdBy: {source, userId}, appointmentMeta: {slotType}, deleted, dateAdded, dateUpdated}, traceId}`, the same for Version v3 and 2021-04-15. `startTime`/`endTime` are ISO 8601 strings with the location's offset (`2026-11-16T10:00:00-06:00`); `appoinmentStatus` is GHL's misspelled duplicate of `appointmentStatus` (never read). This contradicts CA21: no `event` wrapper is sent, so every read of the old parser was AMBIGUOUS:UNEXPECTED_SHAPE (162 in one run). The fake GHL serves exactly this shape (`test/tools/fake-ghl.ts`) | LIVE-verified 2026-11-14 | operator session against `services.leadconnectorhq.com` (no URL: an observed outcome) |
| CA42 | LIVE GHL, pilot location, 2026-11-14 (task ghl-8): E-21 `GET /calendars/events` answers 200 `{events: [...], traceId}`, each entry with the same fields as CA41's `appointment`. The response shape of E-24 (the cancel `PUT`) was not observed and stays UNVERIFIED | LIVE-verified 2026-11-14 | operator session against `services.leadconnectorhq.com` (no URL: an observed outcome) |
| WH01 | Two signature headers: X-WH-Signature (RSA, legacy), X-GHL-Signature (Ed25519, current); GHL will rely only on the latter | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH02 | The legacy header was due for deprecation on 2026-09-01; the live guide still documented both on 2026-11-11 | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH03 | Verify Ed25519 when present, the RSA key only during the transition, reject on failure | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH04 | The guide prints both public keys as PEM; copy them from the live page | documented | https://marketplace.gohighlevel.com/docs/llms/guides/webhook.md |
| WH05 | Only the Conversation Provider section says to verify the raw body; it uses the same Ed25519 key and only that header | documented | https://marketplace.gohighlevel.com/docs/llms/guides/webhook.md |
| WH06 | The platform sample verifies `JSON.stringify(req.body)`; verify the raw bytes and confirm with a real delivery | inferred | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH07 | Non-2xx, timeouts and connection failures get up to 12 retries with exponential backoff and jitter, stopping at the first 2xx; no intervals or receiver timeout published | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH08 | Jitter ranges from seconds to minutes | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH09 | Return 200 even when processing fails; keep 408 or 5xx for real unavailability | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH10 | Store webhook ids to avoid double processing; process idempotently | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH11 | The logs dashboard strongly implies webhookId is stable across retries; no page says so | inferred | https://marketplace.gohighlevel.com/docs/webhook/WebhookLogsDashboard.md |
| WH12 | Webhook logs are kept for 30 days | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookLogsDashboard.md |
| WH13 | The production envelope is likely flat with top-level webhookId, timestamp, appId, versionId; unconfirmed | inferred | https://marketplace.gohighlevel.com/docs/webhook/WebhookLogsDashboard.md |
| WH14 | The ContactCreate example is flat with no webhookId or webhook timestamp | documented | https://marketplace.gohighlevel.com/docs/webhook/ContactCreate.md |
| WH15 | No ordering guarantee is documented; reconcile by dateUpdated or a re-read | inferred | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH16 | No replay window and no key-rotation policy beyond RSA to Ed25519 | inferred | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH17 | The event list covers contacts, appointments, opportunities, messages, app lifecycle and more | documented | https://marketplace.gohighlevel.com/docs/llms.txt |
| WH18 | ContactUpdate fires only for unnamed "specific fields" | documented | https://marketplace.gohighlevel.com/docs/webhook/ContactUpdate.md |
| WH19 | Circuit breaker: over 10,000 deliveries in about 3 days below 90% success → warning; flagged again → paused until re-enabled | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH20 | Manual resend resends the original payload; a failed manual attempt starts no retry cycle; URLs and events are editable on a live app | documented | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide.md |
| WH21 | Defaults: 100 requests per 10 s and 200,000 per 24 h, per Marketplace app per location or company | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH22 | Limits can be customized; the headers show what applies | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH23 | Both windows are fixed, start at the first counted request, do not slide. "A request rejected with a 429 does not count against either limit and does not extend either window." An over-limit request "is rejected before the endpoint runs". The page never says in so many words that nothing was applied | documented, re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH24 | Rate headers (Limit-Daily, Daily-Remaining, Daily-Reset as a ms duration, Max, Remaining, Interval-Milliseconds as window length) come on 429s too | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH25 | A 429 body is `{statusCode: 429, message}` with no Retry-After; wait Daily-Reset or the full interval | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH26 | Share one limiter across workers of one install or PIT; prefer webhooks to polling | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH27 | PIT burst is per PIT per resource and survives rotation; PIT daily is shared by all PITs of the resource; apps keep their own counters | documented | https://marketplace.gohighlevel.com/docs/other/rate-limits.md |
| WH28 | No Idempotency-Key found on Upsert Contact or in the contacts and calendars index; opportunities unchecked; treat creates as non-idempotent | inferred | https://marketplace.gohighlevel.com/docs/llms/v3/llms.txt |
| WH29 | Upsert Contact lists 200, 400, 401, 422; no global error catalog was found | documented | https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact.md |
| WH30 | Access tokens last a day; refresh tokens a year unless used, and each use issues a new one | documented | https://marketplace.gohighlevel.com/docs/oauth/Faqs.md |
| WH31 | The OpportunityStatusUpdate example is flat with no dateUpdated, webhookId or timestamp | documented | https://marketplace.gohighlevel.com/docs/webhook/OpportunityStatusUpdate.md |
| WH32 | The guide's sample decodes both signature headers as base64: `Buffer.from(signature, 'base64')` before `crypto.verify(null, payloadBuffer, publicKeyPem, signatureBuffer)` for `X-GHL-Signature`, and `verifier.verify(publicKeyPem, signature, 'base64')` for `X-WH-Signature`. The prose names no encoding ("We sign the webhook body with our private key"), so applying base64 to live deliveries is inferred until E23 | documented (code sample only), re-fetched 2026-11-11 | https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide/ |

Open questions the research left are mapped to experiments in §22.2 (E01–E30) or are avoided by design: the
`client_credentials` grant, upsert matching and upsert without email or phone, the advanced opportunity search syntax
[OP09·U], block-slot rules and the two daily-limit fields are not used; webhook ordering, receiver timeout and retry
schedule are designed around (§14.3).

---

## Appendix B. Glossary

| Term | Meaning here |
|---|---|
| GHL | GoHighLevel, branded HighLevel; API host `services.leadconnectorhq.com` (LeadConnector) |
| Agency / Company; Sub-account / Location | The top GHL account; one GHL workspace under it (here, one per dealership) |
| Company token / Location token | OAuth access tokens for agency APIs and for one location's APIs (§2.3) |
| PIT | Private Integration token: a static, scoped token created in GHL settings (§2.1 mode A) |
| Marketplace app | A GHL app with OAuth install, webhooks and its own rate counters (§2.1 mode B) |
| Link; binding | `ghl_location_links` (one location to one dealership); `ghl_dealership_config` (the operator's calendar, pipeline, stages, fields) |
| Owner tenant | `owner_tenant_id`: the tenant an unmapped link or credential belongs to, whose admins alone (with platform admins) may map it; NULL = Dreidas platform (X8) |
| Slot-hold check | The send-time refusal when another booking of the dealership holds the slot (§11.3) |
| Environment wall | Testmarket data only to sandbox links, live data only to production links (X9) |
| Operation key; ledger | Our stable, tenant-unique name for one intended GHL effect; `ghl_operations`, the durable record of each write |
| `PREPARED` / `SENT` / `ACKNOWLEDGED` / `CONFIRMED` | Recorded, nothing sent / maybe sent / GHL answered 2xx / read back and matched |
| `UNKNOWN`; `DIVERGED` | May or may not have happened, never resent, resolved only by a read or an operator; exists but differs from what we asked |
| Marker | `ML-xxxxxx`, derived from the operation key and written into the GHL object so a read can find it |
| Reconcile-first read | The read before a create that finds an earlier attempt's result |
| Settle window | How long after a write a search or list can be trusted to show it |
| Lookup fence | The `SENT` condition that stops two creates for one phone or email (§6) |
| Re-arm | Reusing a `REJECTED` or `CANCELLED` ledger row for the same key as a fresh `PREPARED` attempt (§17.2) |
| Shared opportunity | The one GHL opportunity per contact per pipeline that all of that buyer's leads count toward (§7.3 rule 1) |
| Entity refresh | A coalesced, read-only re-check of one GHL object triggered by a webhook (`ghl_entity_refreshes`, §14.3) |
| Rule M; V1–V4 | The match rule for our appointment (§12.1); the appointment verification reads (§12.2) |
| Bucket | One rate counter: burst or daily, per app or PIT, per location or company (§15) |
| Single-flight refresh; generation | One token refresh per credential at a time (§4.3); the credential version that fences token writes |
| Signature basis | Whether GHL's webhook signature covers the raw body or a re-serialization (E23) |
| GDn, En, T-Gnn | Owner decisions (§24), sandbox experiments (§22.2), contract tests against the fake server (§22.1) |
| Testmarket | Dreidas's own test marketplace app; every current platform result runs on it |
