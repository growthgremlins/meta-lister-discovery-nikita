# Reply-draft provider contract, version 1

**Status: No production reply AI exists (2026-11-15). The training dashboard (gpt-6.1-terra, D28) is training only.
Every reply-AI result is NOT RUN / BLOCKED until a deployed service passes these contract tests and the owner approves
its use.**

Task `ai-2-reply-provider-contract` (owner directive 2026-11-15, item 10: contract only). Code:
`src/cloud/assistant/reply-provider.ts`. Test: `test/cloud.reply-provider.test.ts` (STUB: a local server on
127.0.0.1; no external host is contacted).

ai-1 (`docs/specs/ASSISTANT_CONTRACT.md`) defines the calls the AI makes into the platform. This contract defines the
other direction: how the platform asks a reply AI for a **draft** answer to a buyer.

## What this is not

- A draft is only ever returned to the caller. No code path in this task sends, queues or stores a reply. It does not
  touch `SEND_REPLY`, the job engine or the inbox.
- Nothing outside the tests imports the module yet. A test fails if any code file outside `test/` does (`src/`,
  `scripts/`, `ops/`, tooling and config; folders git ignores are skipped).
- Facebook inbox and replies stay closed (O01/O02 are unverified external gates). `OPEN_PLATFORMS` stays
  `{'testmarket'}`.
- A fake or training result is never a production result. The fake provider labels its drafts
  `[FAKE DRAFT, not for sending]`, names itself `fake` and cannot be selected by a setting.

## Request

The caller supplies a `ReplyDraftInput` and its principal (ai-1's `AssistantPrincipal`). `buildReplyDraftRequest` adds
the tenant and dealership from the principal. A body that carries `tenantId` or `dealershipId` is refused
(`INVALID_REQUEST`), because every schema is strict.

| field | type | rule |
|---|---|---|
| `contractVersion` | `1` | missing or different: `UNSUPPORTED_VERSION` |
| `leadId` | string, 1 to 100 | ai-1's lead id |
| `vehicle` | object or null | `{ vehicleId, title, year, make, model, trim?, priceCents \| null, mileage \| null, status: 'IN_STOCK' \| 'SOLD', facts: string[] }`; at most 30 facts of 300 chars |
| `conversation` | array, 1 to 50 | `{ from: 'buyer' \| 'dealer', text: 1 to 2,000 chars, at: ISO 8601 with Z or offset }`, in time order, the last from the buyer |
| `allowedActions` | array, no repeats | from `answer_questions`, `ask_contact_info`, `suggest_booking` |
| `correlationId` | string, 1 to 120 | echoed by the answer |

The provider receives `ReplyDraftRequest`: the same fields plus `tenantId` and `dealershipId`. This is the http
provider's POST body. Extra fields at any level are refused.

## Response

| field | type | rule |
|---|---|---|
| `contractVersion` | `1` | |
| `correlationId` | string | must equal the request's |
| `draftText` | string, at most 2,000 chars | empty only when `needsHuman` is true |
| `intent` | closed list | `vehicle_availability`, `price_objection`, `financing`, `trade_in`, `vehicle_details`, `appointment_request`, `general` |
| `bookingSuggestion` | optional | `{ call: 'book', slotStart }`: it names ai-1's `book` call and does not book. It is allowed only when `allowedActions` has `suggest_booking`. |
| `confidence` | number 0 to 1 | |
| `provider`, `model` | strings | the service's name and model id |
| `needsHuman` | boolean | the AI asks for a person |

Extra fields, an unknown intent, a wrong correlation id or a booking suggestion the dealership does not allow:
`INVALID_RESPONSE`.

## Results and errors

`draft(principal, input)` answers `{ ok: true, draft }` or `{ ok: false, error: { code, message }, needsHuman: true }`.
It does not throw for bad input or a failed service. If there is no draft, the caller may only mark the conversation
for a person.

| code | when |
|---|---|
| `NOT_CONFIGURED` | the none provider; or the token file is missing, empty or not a single token |
| `UNSUPPORTED_VERSION` | `contractVersion` missing or not 1 |
| `INVALID_REQUEST` | bad principal, the input fails the schema, or the body is over 256 KiB |
| `TIMEOUT` | no full answer within the timeout (default 15 s, max 60 s; the body read counts too) |
| `UNAVAILABLE` | the service cannot be reached |
| `UNAUTHORIZED` | HTTP 401 or 403 |
| `PROVIDER_ERROR` | any other non-2xx status, including a redirect (redirects are not followed) |
| `RESPONSE_TOO_LARGE` | the answer is over the cap (default 64 KiB, max 1 MiB), by header or while streaming |
| `BAD_RESPONSE` | the answer is not JSON |
| `INVALID_RESPONSE` | the answer fails the response checks above |

Error messages list field paths only, never values. They never hold the token, the URL, the conversation or the
service's answer.

## Providers

- **`none` (the default).** Always `NOT_CONFIGURED`. With `META_LISTER_REPLY_PROVIDER` absent, empty or `none`,
  `replyProviderFromEnv` returns it. A URL and token file without the provider setting do not switch anything on.
- **`fake` (tests only).** Deterministic. It sorts the last buyer message into an intent with keyword rules. It can
  take a scripted answer, which goes through the same response checks. `createFakeReplyProvider` throws outside a
  test run (`VITEST` or `NODE_ENV=test`). `META_LISTER_REPLY_PROVIDER=fake` is refused.
- **`http` (off unless configured).** It needs all of `META_LISTER_REPLY_PROVIDER=http`,
  `META_LISTER_REPLY_PROVIDER_URL` (https only) and `META_LISTER_REPLY_PROVIDER_TOKEN_FILE`. The optional
  `META_LISTER_REPLY_PROVIDER_TIMEOUT_MS` sets the timeout. A missing setting throws, naming the setting. It sends one
  `POST` with `Authorization: Bearer <first line of the token file>` and makes **no retry**. The token file is read on
  each call. A URL with a user name or password is refused. Plain http is allowed only to loopback, and only in
  tests. One log line per call carries the correlation id, tenant, dealership, outcome code, HTTP status and
  duration. It never carries the token, the URL or any message text. Nothing builds this provider yet.

## What Trainer D's service must implement to plug in

1. An HTTPS endpoint that accepts `POST` with `content-type: application/json` and the `ReplyDraftRequest` body above.
   It must refuse unknown fields or ignore them safely; the platform never sends any.
2. Bearer-token authentication. Answer `401` for a missing or wrong token. Never echo the token. The token is issued
   to the platform out of band. Where it is stored and how it is rotated is part of ai-1's open service-principal
   decision.
3. Within the timeout, a `200` with one JSON `ReplyDraftResponse` under 64 KiB. Echo `correlationId`. Use only the
   closed intents. Keep `draftText` at or under 2,000 chars. Set `provider` and `model` truthfully.
4. Use only the facts in the request (the vehicle and the conversation). No price, financing, trade-in value or
   booking promise beyond them. A booking is only ever a `bookingSuggestion`. The platform checks the slot and books
   through ai-1 under its own approval rules.
5. When unsure, set `needsHuman: true`. That includes a buyer asking for a person, a complaint, or anything outside
   the facts. `draftText` may then be empty.
6. Treat every request as scoped to its `tenantId` and `dealershipId`. Keep no conversation data across dealerships.
7. Pass `test/cloud.reply-provider.test.ts`'s http cases with the stub replaced by the real service, in a sanctioned
   test environment. Then the owner decides on use. Until both happen, the status line at the top stands.

## Alignment with the training data (`ai-training/`, read only)

| training dashboard | this contract | difference |
|---|---|---|
| conversation `{ role: 'buyer' \| 'salesperson', text }` (`store.mjs`) | `{ from: 'buyer' \| 'dealer', text, at }` | `salesperson` is `dealer` here; the brief names the dealership side, and a reply may come from staff or a draft. `at` is new: training turns have no timestamps in the prompt. |
| buyer message limit 2,000 chars | message text 2,000 chars | same |
| reply limit 4,000 chars (rewrites) | draft 2,000 chars | shorter here: a Marketplace reply is short, and the cap bounds what a person reviews |
| categories (`seed.mjs`): Vehicle Availability, Price Objections, Financing Questions, Trade-In Questions, Vehicle Details, Appointment Requests, General Buyer Questions | intents `vehicle_availability`, `price_objection`, `financing`, `trade_in`, `vehicle_details`, `appointment_request`, `general` | one intent per starter category, same order. Training categories are editable by Trainer D; the contract's list is closed, so a new category needs a contract change. "Free conversation" is a test mode, not an intent. |
| vehicle sheet: `title`, `price` in dollars, `mileage`, `facts[]` (`vehicles.mjs`) | `title`, `priceCents`, `mileage`, `facts[]`, plus `vehicleId`, `year`, `make`, `model`, `trim`, `status` | price in cents, as ai-1's `AssistantVehicle` |
| dealership name, address and hours on the sheet | not in v1 | real slots come from ai-1's `availability` call; hours can be added in a later version |
| reply record `provider`, `model` | `provider`, `model` | same names |
| "Appointment Requests: do not confirm a booked appointment" | `bookingSuggestion` names `book`, never books | same rule |

## Not in scope

- No route.
- No caller.
- No sending, queueing or storing of a reply.
- No migration.
- No new dependency.
- No change to ai-1's files, the job engine, `SEND_REPLY` or `ai-training/`.
