# Assistant service contract, version 1

Task `ai-1-assistant-contracts`. Code: `src/cloud/assistant/contracts.ts` (types and zod schemas) and
`src/cloud/assistant/service.ts` (the facade). Test: `test/cloud.assistant-contracts.test.ts`.

These are the typed calls the future sales AI will make. An operator tool can use the same calls. **Cloud only:** there
is no HTTP route and no service-principal authentication yet (see "Open decision" below). The in-cloud conversation
runtime calls them through the scoped conversation principal (task ghl-13, see "The conversation principal" below).
Results are **testmarket only**. Against the fake GHL a booking is **SIMULATED** (`simulated: true`). Nothing here touches Facebook.

## Principal and scope

`createAssistantService(cloud, principal, { runner?, now? })` with:

| field | type | meaning |
|---|---|---|
| `tenantId` | string | the tenant the call is scoped to |
| `dealershipId` | string | the dealership the call is scoped to; it must belong to `tenantId` |
| `actor` | `'ai' \| 'operator'` | who acts; stored as the booking's `approvedBy` |
| `ref` | string, 1 to 80 chars | a conversation or session id; stored as the booking's `approvalRef` |

- The principal is checked with zod when the service is built (a bad one throws).
- Every call checks again that the dealership belongs to the tenant.
- Requests never carry a tenant or dealership id: the facade adds them from the principal. A request that tries to
  add one is `INVALID_INPUT`, because all schemas are strict.
- Any lead, vehicle or booking outside the principal's dealership answers `NOT_FOUND`. That includes another
  dealership in the same tenant and another tenant. The answer is the same as for an id that does not exist, so it
  does not reveal that the object exists.
- Writes go through the existing GHL services (ghl-2 lead sync, ghl-3 booking). They audit each write under the system
  actor `assistant:<actor>:<ref>`. The facade writes nothing itself and makes no HTTP call inside a transaction.
- The platform wall stays in force. A lead from a non-testmarket account is refused (`REFUSED_ENVIRONMENT` or
  `REJECTED PLATFORM_NOT_TESTMARKET`) and nothing is written. The one exception is the pilot-lead setting below.

## Envelope and errors

- Every request carries `contractVersion: 1`. Every result carries `contractVersion: 1` and `ok`.
- If `contractVersion` is missing or different, the result is `UNSUPPORTED_VERSION`.
- The assistant's own errors are `{ contractVersion: 1, ok: false, error: { code, message? } }`:

| code | when |
|---|---|
| `UNSUPPORTED_VERSION` | `contractVersion` is missing or is not `1` |
| `INVALID_INPUT` | the request fails the schema, or a contact fact is refused (bad E.164 phone, or a message that is not a buyer message of the lead's thread) |
| `NOT_FOUND` | the dealership is not in the tenant, or the lead, vehicle, booking or request id is not in the dealership |
| `STAGE_NOT_SUPPORTED` | an opportunity stage other than `ENGAGED` was requested |
| `NOT_ALLOWED` | the conversation principal has no call of that name (ghl-13) |
| `AGREEMENT_REQUIRED` | a booking through the conversation principal names no agreement message (ghl-13) |
| `AGREEMENT_INVALID` | the agreement message is not a buyer (IN) message of the lead's own thread (ghl-13) |
| `AGREEMENT_SLOT_MISMATCH` | the agreement message already approved a booking of another slot (ghl-13) |
| `REAL_TRAFFIC_DISABLED` | a write for a lead that is not testmarket while real-customer writes are off (D31, ghl-13) |

- The booking calls can also return the ghl-3 `GhlBookingError` union, unchanged: `NOT_CONFIGURED`, `DISABLED`,
  `LOCATION_MISMATCH`, `TIMEZONE_MISMATCH`, `SLOT_NOT_AVAILABLE`, `SLOT_TAKEN`, `NEEDS_CONTACT_INFO`,
  `ALREADY_BOOKED`, `IN_PROGRESS`, `BOOKING_UNKNOWN`, `PROVIDER_UNAVAILABLE`, `REJECTED`.
- Unexpected failures (database down, for example) are thrown, not turned into a result.

## Calls

### 1. `lookupLead`

- **Request:** `{ contractVersion, leadId }` or
  `{ contractVersion, conversation: { accountId, externalThreadId } }`, exactly one form.
- **Result:**
  - `lead`: `{ leadId, status, accountId, platform, externalThreadId, buyerHandle, createdAt }`;
  - `vehicle`: an `AssistantVehicle`, or null;
  - `attribution`: `{ listingId, externalListingId, listingUrl, accountId, platform }`;
  - `crm`: the ghl-2 `LeadSyncResult`;
  - `contact`: `{ hasPhone, hasEmail }`.
- The buyer's phone, email and name are **not** returned (data minimisation). The AI learns only whether a fact is on
  file.
- **Errors:** `UNSUPPORTED_VERSION`, `INVALID_INPUT`, `NOT_FOUND`.
- **Idempotency:** read only.

### 2. `lookupInventory`

- **Request:**
  - `{ contractVersion, filter?: { make?, model?, yearMin?, yearMax?, maxPriceCents?, maxMileage? }, limit? }`;
  - `limit` runs from 1 to 50 and defaults to 20;
  - or `{ contractVersion, vehicleId }`. The two forms cannot be combined.
- **Result:** `{ vehicles: AssistantVehicle[], truncated }`.
  - `AssistantVehicle` is `{ vehicleId, title, year, make, model, trim, vin, stockNumber, priceCents, mileage, status,
    listingUrl }`.
  - `priceCents` is whole-dollar cents.
  - `listingUrl` is the URL of the newest LIVE listing in this dealership, or null.
- The filter form returns only this dealership's `IN_STOCK` vehicles, cheapest first. `make` and `model` match exactly,
  ignoring case.
- The `vehicleId` form returns this dealership's vehicle in any status, so the AI can tell a buyer a car is sold.
- **Errors:** `UNSUPPORTED_VERSION`, `INVALID_INPUT`, `NOT_FOUND` (a `vehicleId` of another dealership).
- **Idempotency:** read only.

### 3. `contactSyncStatus`

- **Request:** `{ contractVersion, leadId }`.
- **Result:** `{ leadId, sync: LeadSyncResult }`, where `sync.status` is one of `NOT_REQUESTED`, `QUEUED`, `SYNCED`,
  `NEEDS_CONTACT_INFO`, `NEEDS_CONFIGURATION`, `DISABLED`, `REFUSED_ENVIRONMENT`, `UNKNOWN`, `FAILED`.
- **Errors:** `UNSUPPORTED_VERSION`, `INVALID_INPUT`, `NOT_FOUND`.
- **Idempotency:** read only.

### 4. `requestContactSync`

- **Request:**
  `{ contractVersion, leadId, requestId, contact?: { displayName?, phoneE164?, email?, messageId } }`.
- **Result:** `{ leadId, sync: LeadSyncResult }`.
- This is a ghl-2 `requestLeadSync` with trigger `MANUAL`. Contact facts must cite `messageId`, which must be a buyer
  (IN) message of the lead's own thread. The AI cannot supply staff-provenance facts.
- The sync itself runs later, on the GHL runner. A `QUEUED` result means it was accepted, not that it was sent.
- **Errors:** `UNSUPPORTED_VERSION`, `INVALID_INPUT`, `NOT_FOUND`. GHL refusals come back as a `sync.status`
  (`REFUSED_ENVIRONMENT`, `NEEDS_CONFIGURATION`, `DISABLED`, and so on), not as errors.
- **Idempotency key:** `requestId`, per lead. The same `requestId` again returns the current state and changes nothing.

### 5. `requestOpportunityStage`

- **Request:** `{ contractVersion, leadId, stage, requestId }`. `stage` is one of `NEW_LEAD`, `ENGAGED`,
  `APPOINTMENT_BOOKED`, `APPOINTMENT_COMPLETED`.
- **Result:** `{ leadId, stage: 'ENGAGED', reachedStage, sync }`.
  - `reachedStage` is the furthest stage recorded after the call, or null when GHL holds no row for the lead.
- Only `ENGAGED` can be requested. It runs as a ghl-2 lead sync with trigger `ENGAGED`. The stage is recorded only when
  the sync is accepted (for example, not while contact info is missing).
- `APPOINTMENT_BOOKED` and `APPOINTMENT_COMPLETED` follow the ghl-3 booking events. Moves only go forward. There is no
  won, lost or delete.
- **Errors:** `UNSUPPORTED_VERSION`, `INVALID_INPUT` (an unknown stage), `NOT_FOUND`, `STAGE_NOT_SUPPORTED`. Nothing is
  written when the result is an error.
- **Idempotency key:** `requestId`. The stage event key is `engaged:<requestId>`.

### 6. `availability`

- **Request:** `{ contractVersion, leadId? }`.
- **Result:** the ghl-3 `GhlAvailabilityResult`, `{ timezone, slots: GhlSlot[] }`.
- **Errors:** the assistant errors, plus `NOT_CONFIGURED`, `DISABLED`, `TIMEZONE_MISMATCH`, `PROVIDER_UNAVAILABLE`,
  `REJECTED`.
- **Idempotency:** read only. It reads the GHL free-slot endpoint.

### 7. `checkSlot`

- **Request:** `{ contractVersion, slotStart }`. `slotStart` is ISO 8601 with `Z` or an offset.
- **Result:** the ghl-3 `GhlSlotCheckResult`: `AVAILABLE { slot }` or `NOT_AVAILABLE { alternatives }`.
- **Errors:** as for `availability`. A time without a zone gives `SLOT_NOT_AVAILABLE TIME_NOT_ISO_WITH_OFFSET`.
- **Idempotency:** read only.

### 8. `book`

- **Request:** `{ contractVersion, leadId, slotStart, requestId, agreement? }`. `agreement` is
  `{ messageId }`: the buyer message that agreed to this exact slot (ghl-13).
- `approvedBy` and `approvalRef` come from the principal, never from the request. With an `agreement`, the
  `approvalRef` is `msg:<messageId>`.
- The agreement message must be an IN (buyer) message of the lead's own thread, else `AGREEMENT_INVALID`. One message
  approves one slot: if it already approved a booking of another slot of this lead, the answer is
  `AGREEMENT_SLOT_MISMATCH`. The conversation principal requires an agreement (`AGREEMENT_REQUIRED` without one).
- The cloud checks only where the message comes from and that it binds one slot. Whether the text really agrees is
  the conversation runtime's decision.
- **Result:** the ghl-3 `GhlBookingResult`. `BOOKED` comes only after a verifying read. It includes `verified: true`,
  `simulated`, `appointmentId` and `ghlEventId`.
- **Errors:** the assistant errors, plus the full `GhlBookingError` union. `BOOKING_UNKNOWN` is settled only by reads
  (the booking sweep); the caller must not send a new request.
- **Idempotency key:** `requestId`, unique per tenant (the `ghl_appointments` pair `tenant_id, request_id`).
  - The same `requestId` with the same lead and slot returns the stored outcome and sends nothing.
  - The same `requestId` with another lead or slot gives `REJECTED REQUEST_ID_REUSED`.
  - Use a fresh UUID for each new booking intent.

### 9. `bookingStatus`

- **Request:** `{ contractVersion, leadId?, requestId? }`.
- **Result:** `{ ok: true }` plus the ghl-3 `GhlBookingStatus`, `{ bookings: [...] }`. Without a filter, it lists this
  dealership's bookings.
- **Errors:** the assistant errors. `NOT_FOUND` when the `leadId` is not in the dealership, or the `requestId` has no
  booking there.
- **Idempotency:** read only.

### 10. `cancelBooking`

- **Request:** `{ contractVersion, ghlEventId }`.
- **Result:** the ghl-3 `GhlCancelResult`, `{ status: 'CANCELLED', appointmentId }`.
- **Errors:** `NOT_FOUND` when there is no BOOKED appointment with that event in this dealership, plus `DISABLED`,
  `BOOKING_UNKNOWN`, `IN_PROGRESS`, `REJECTED`.
- **Idempotency key:** the appointment. The cancel operation is keyed `ghl_appt_cancel:<appointmentId>`. Once an
  appointment is cancelled, a second cancel answers `NOT_FOUND`, because no BOOKED appointment is left.

## Open decision (owner and security): the AI service principal

No route may expose these calls until the owner and security review decide the following. Until then, only in-process
code builds a principal, and only in tests.

1. **Identity.** What the AI service principal is: one per tenant, one per dealership, or one per deployment acting on
   behalf of many dealerships. Also, who may create and revoke it.
2. **Credential.** How the AI authenticates: a scoped API key, a signed service token, or mTLS. Also its lifetime, its
   rotation, where it is stored, and confirmation that it is never logged.
3. **Scope binding.** How the credential is bound to `tenantId` and `dealershipId`, so a caller cannot choose them, and
   whether the AI may book without operator approval (`actor: 'ai'`) or only propose bookings.
4. **Rate limits.** Per principal and per dealership limits for lookups, contact syncs and bookings, and what happens
   at the limit. These sit on top of the GHL client's own rate limiter.
5. **Audit and kill switch.** Whether `ref` must be a known conversation id, how to disable one AI principal at once,
   and how its actions show in the operator console.

## The conversation principal (task ghl-13)

Code: `src/cloud/assistant/principal.ts`. Test: `test/cloud.assistant-principal.test.ts` (fake GHL, SIMULATED).

`openConversationPrincipal(cloud, { tenantId, dealershipId, accountId, externalThreadId }, { runner?, now?,
realCustomerWrites? })` returns `{ ok: true, principal }` or an assistant error.

- **Bound to one conversation.** Opening it resolves the account and its external thread id to one lead of that
  dealership and tenant. Another dealership, tenant, account or thread answers `NOT_FOUND`.
- **Facade calls only.** It has the ten calls above (`lookupLead` to `cancelBooking`) and `call(name, input)` for a
  tool call by name. Any other name answers `NOT_ALLOWED`. The object is frozen and holds no database or GHL client.
- **One lead.** A call names the bound lead or no lead (the principal fills it in). Another lead answers `NOT_FOUND`.
  A cancel must name an event of this lead's own bookings, else `NOT_FOUND`.
- **Booking.** It requires an `agreement` (see `book`). It reads free slots on the calendar mapped to the lead's
  account, books, reads the appointment back (E-23) and then moves the opportunity to Appointment Booked (E-18). One
  appointment per lead and slot across retries, restarts and uncertain answers: the GHL ledger key
  `book:<lead>:<slot>`, and UNKNOWN is settled only by reads.
- **Audit.** The GHL services record its writes under the system actor `assistant:ai:conv:<leadId>`.
- **Real-customer writes (D31).** For a lead that is not testmarket, a write call (`requestContactSync`,
  `requestOpportunityStage`, `book`, `cancelBooking`) answers `REAL_TRAFFIC_DISABLED` before any other work, and is
  audited as `ASSISTANT_REAL_TRAFFIC_REFUSED`. The option `realCustomerWrites` is off unless set to `true`, and no
  code sets it. Even when it is on, the GHL walls (testmarket leads only, sandbox links only) still refuse.
- **No HTTP route.** The conversation runtime runs inside the cloud process and calls the principal in process. A
  route would need a service credential and the decision below; this task needs neither.

## The pilot-lead setting (task ghl-14)

Code: `src/cloud/ghl/pilot-leads.ts`. Test: `test/cloud.ghl-pilot-lead-wall.test.ts` (fake GHL only, SIMULATED).

`META_LISTER_GHL_PILOT_LEADS` is read once when the cloud starts. It is off unless it says `enabled`. Absent, empty or
`disabled` means off. Any other value logs a warning that names the setting (not the value) and stays off. It only
matters when GHL itself is on (`META_LISTER_GHL_ENABLED=1`).

**What it opens.** With the setting on, the GHL platform wall also admits a lead when all of these are true:

- the lead's account is a `facebook_marketplace` account;
- that account is on the Facebook pilot list of this start (pil-4a, `META_LISTER_PILOT_FACEBOOK_ACCOUNTS`, or the
  older single pil-3 setting when the list is empty);
- the account is `READY` (a paused account, `NEEDS_ATTENTION` or `DISABLED`, is refused);
- the account belongs to the lead's own tenant and dealership.

Such a lead goes through the same chain as a testmarket lead: contact sync, opportunity, free slots, booking, the
appointment read-back and the Appointment Booked stage. The wall is checked at every step: the lead request, the
status view, free slots, booking, and again in the ledger runner just before each send. A `GHL_LEAD_SYNC_REQUESTED`
audit for such a lead carries `platform_wall: "PILOT_ACCOUNT"`.

**What stays walled, whatever the setting says.**

- Every other non-testmarket lead: an account taken off the pilot list, an unlisted account, a paused account, or a
  lead whose account is in another tenant or dealership. They get the same refusal as before (`REFUSED_ENVIRONMENT
  PLATFORM_NOT_TESTMARKET`, `REJECTED PLATFORM_NOT_TESTMARKET`, or `PLATFORM_REFUSED` in the runner) and nothing is
  written or sent.
- The sandbox-link wall: a lead goes only to a sandbox link in `TESTMARKET` write mode. A production link takes no lead
  (`PRODUCTION_LINK_TAKES_NO_LEADS`), and the database refuses a lead operation on it.
- D33: the booking uses the link's own calendar (or the calendar mapped to the account). No real calendar (gate P7).
- The assistant's own real-customer switch (D31, above). The conversation principal still answers
  `REAL_TRAFFIC_DISABLED` for a pilot lead unless it was opened with `realCustomerWrites: true`, and no code does that.
- The ENGAGED auto-sync sweep still picks testmarket leads only. A pilot lead is synced only when asked.
- No blind retries: an UNKNOWN contact or appointment is settled only by a GHL read, and a retry never makes a second
  contact, opportunity or appointment.

A pilot contact still gets the `ml-testmarket` tag and the "Meta Lister lead (testmarket)" note: the tag is how the
ledger finds its own contacts again, so it is left as it is.

Every result is testmarket only and SIMULATED until the owner approves a live run (gates P3, P7).

## Not in scope

- No HTTP route.
- No service authentication.
- No conversation or reply logic, and nothing in `ai-training/`.
- No change to `src/cloud/ghl/**` in ai-1. (ghl-13 added the per-account calendar mapping, the agreement in the
  booking details and the E-22 `assignedUserId`, all without a migration. ghl-14 added the pilot-lead setting, also
  without a migration.)
- No new migration.
- No new dependency.
