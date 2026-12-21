# AI conversation runtime (task ai-5-conversation-runtime, D38)

Status: built and tested against a local fake model server only. **Testmarket only. No real model API, no real GHL
and no Facebook were used.** All evidence is SIMULATED.

This is the smallest production runtime behind the reply-provider contract (`REPLY_PROVIDER_CONTRACT.md`). It drafts
one reply per buyer message from the dealership's active configuration (`ASSISTANT_CONFIG.md`, ai-4) and the verified
facts. It books a visit only through the conversation facade (`ASSISTANT_CONTRACT.md`) and only after the buyer has
clearly agreed. It checks every draft before anything is queued.

Code: `src/cloud/assistant/runtime/`. Tests: `test/cloud.ai-runtime.test.ts`, with the fake model server in
`test/tools/fake-model.ts`.

## Turning it on

The runtime is off unless `META_LISTER_REPLY_PROVIDER=model` is set. If that setting is absent (or `none`), nothing
in the runtime runs. The inbox then sends today's fixed reply text, exactly as before.

| Setting | Meaning |
| --- | --- |
| `META_LISTER_REPLY_PROVIDER=model` | Selects the runtime. Required. |
| `META_LISTER_MODEL_API` | `anthropic` or `openai`. Required. |
| `META_LISTER_MODEL_CREDENTIAL_DIR` | The folder that holds the key files the configurations name. Required. |
| `META_LISTER_MODEL_BASE_URL` | Optional. Must be https. Plain http to loopback is allowed only inside a test run. |

Each dealership's active configuration supplies the rest:

- `settings.provider` must be `http` for the model to be called. With `none`, the runtime falls back to today's reply.
- `settings.model`, `maxDraftChars`, `timeoutMs` and `temperature` are read from the configuration.
- `settings.credentialFile` is a file name inside the credential folder. It is never a path; `..` and `/` are refused.

The inbox reads these settings from the cloud process environment on its first ingest
(`conversationRuntimeFor(cloud)` in `src/cloud/services/inbox.ts`). Setting `META_LISTER_REPLY_PROVIDER=model` on
the cloud host therefore turns the runtime on for every dealership whose active configuration selects the model; no
other wiring is needed. Its log lines (`model call`, `conversation paused`, `BAD_SETTINGS`) go to stdout as JSON
lines tagged `{"svc":"cloud"}`, like the rest of the cloud, unless a caller passes its own logger.

A bad setting makes the runtime log one error line, `BAD_SETTINGS`. The line names the setting, never its value. The
runtime then stays off, so inbox ingest keeps working with today's reply.

## The adapters (`adapters.ts`)

The adapters use plain `fetch`. There is no SDK and no new dependency.

- **Anthropic:** `POST /v1/messages` with the `x-api-key` and `anthropic-version` headers. The body holds `model`,
  `max_tokens`, `system` and `messages`.
- **OpenAI:** `POST /v1/chat/completions` with a Bearer key. The body holds `model` and `max_completion_tokens`, with
  the system message first, plus `temperature` if one is set.

Every draft makes exactly one request, with no retry. The key is read from the credential file on each call. It goes
only into the API's own header, and it never appears in a log line, an error, an audit row or a job.

Typed outcomes:

| Outcome | Cause |
| --- | --- |
| `UNAUTHORIZED` | HTTP 401 or 403 |
| `PROVIDER_ERROR` | Any other non-2xx status |
| `REFUSED` | The model refused |
| `TRUNCATED` | The answer was cut off (`max_tokens` or `length`) |
| `BAD_RESPONSE` | The answer was not JSON |
| `RESPONSE_TOO_LARGE` | The answer was over the size limit |
| `TIMEOUT` | The request timed out |
| `UNAVAILABLE` | A network error |
| `NOT_CONFIGURED` | No usable credential file, or a timeout out of range. No request is made. |

Each call writes one log line, `model call`, holding only the correlation id, tenant, dealership, model, outcome,
HTTP status and milliseconds.

## What the model is given (`prompt.ts`)

The system prompt is built in this fixed order:

1. The role: answer, qualify, collect contact details and book visits, with no routine handoff to a person.
2. The dealership's effective instructions: the global instructions, then the override's.
3. **Verified facts.** These are the vehicle's title, price, mileage, sold or still-available status, VIN, stock number and
   listing. A missing fact is shown as "not on file".
4. The dealership's hours and time zone, and the dates of today and tomorrow there (#388; the prompt changes daily). A
   message from an earlier day gets its own dates: its "tomorrow" is the day after it was written.
5. **Free times.** These are read from the calendar through the facade's `availability` (at most 6), each with its
   `bookSlotStart`. If the calendar cannot be read, the prompt says that no free times are available.
6. Whether a phone number or email is on file. Only yes or no is given, never the details.
   After it, a buyer's booked visit that still stands is named on its own line (#406): its time is no longer free, and
   without the line the model told booked buyers that their time was wrong or taken. Then comes the agreed-time line
   for a held time. A held time that is the buyer's own booked visit (staff booked it outside the chat) gets no "no
   longer free" line (#408).
7. The rules:
   - state only the facts above;
   - use no other numbers;
   - answer cash, financing and trade-in questions truthfully, with no credit approval, rate, payment or trade value;
   - offer only the listed times;
   - set `bookSlotStart` when, and only when, the buyer clearly agrees, in that same answer, with or without a phone on
     file (#406); name that time exactly as listed (its day, date and time) and no other day, date or time;
   - ask for contact details when none are on file;
   - pause only for an unsafe request or an action that cannot be verified;
   - keep under the size limit.
8. The answer format: one JSON object `{reply, intent, bookSlotStart?, pause?, confidence}`.
9. Up to `maxExamplesInPrompt` approved examples. These are for style only.

The user message is the transcript ("Buyer: …" and "Dealer: …"). The prompt hash is the sha256 of the canonical JSON
of `{system, messages}`. Two equal configurations with equal facts give byte-identical prompts.

## One turn (`conversation.ts`, `draftConversationReply`)

1. Resolve the dealership's effective configuration. If there is none, or the provider is `none`, fall back to
   today's reply.
2. Open the conversation principal for exactly this tenant, dealership, account and thread. Look up the lead and the
   thread. A mixed tenant, dealership or thread falls back before any model call or write.
   - **The message answered.** The inbox passes the external id of the buyer message the `SEND_REPLY` key names
     (`inReplyToExternalMessageId`). The transcript ends with that message, given the thread's newest time, so the
     draft, the key, `in_reply_to_external_message_id` and the dedupe all name the same message even when the sent
     times sort it earlier (the device's report order wins, as on Facebook). If that message is not stored or is the
     dealership's, skip. Without a target (tests, replays), the newest message by sent time is answered, and the turn
     skips when it is the dealership's.
3. Contact capture: a phone number or email in the buyer's newest message is recorded through the facade's
   `requestContactSync`. It is audited as `ASSISTANT_CONTACT_CAPTURED`, with the field names only.
4. Availability: read through the facade. On failure, there are no slots.
5. Draft through the `model` reply provider, then check the draft (see below).
6. Booking: this happens only if all of the following hold (without a phone the time is held, not booked: #361):
   - the model set `bookSlotStart` to one listed slot, or left it out and the runtime took the time itself (#406; on
     2026-12-09 the real model left the field out of 9 of 10 agreeing turns). That backup is stricter. The reply states
     one listed time, not as a question, with "if", to turn it down or asking back ("Does that work?"); a courtesy ("let
     me know if anything changes"), a question about something else ("Do you have a trade-in?") or the question for the
     name and number around the time does not matter. The
     buyer picked that time, or said nothing but yes to it and the reply takes it as agreed. "Let me check with my wife"
     is never taken. The backup also acts when the model marked another listed time than the one its reply states
     (#408 item 0; 2 of 356 real answers on 2026-12-09: "You are booked for Thursday at 1:00 PM." with 2:00 PM marked):
     the stated time is taken, and then only when the buyer picked it; a plain yes or a number alone is not enough
     against the model's mark, and a marked time that is not listed still fails `INVENTED_SLOT`.
     The `ASSISTANT_BOOKING_HELD` audit row says which in `time_from` (`model` or `runtime`);
   - the buyer's newest message clearly agrees to that one time. Agreement is a "yes" to a dealer message that offered
     only that time, or a pick that fits exactly one time (`pickedSlot`): the weekday and hour against the listed times
     ("Thursday at 1"), or the hour alone against the times offered last ("1pm works", `offerIn`). A pick needs an agreeing word,
     unless that time was just offered and the message holds nothing but the pick (`onlyPicks`: "Thursday at 1", "I can
     come at 10", "I can bring it in Thursday at 1", #550). Weekdays are read in English and Spanish; "today" and
     "tomorrow" are read as dates in the dealership's time zone when the message was sent today (`withDates`). With no
     time held, a phone number sent in answer to a message that stated one listed time and asked for the number is
     agreement too. Not when that message only promises a call. The reply need not say the
     time again: when the dealership took that time or said it holds it, and the buyer's message holds only the name and
     contact details (`onlyContact`), "Thank you, Mike." books it, unless the reply turns the time down, names another,
     leaves it open or promises a call. A reply that asks for the name holds it first. A question, a "maybe", a refusal
     ("can't"), two times, a limit ("after 1"), another date or "next Thursday" is no agreement. "Busy", "too early" and
     "might" refuse only the time in their own clause ("10 is too early, 1pm works" picks 1 PM). Questions
     and conditions (D101, #554; the same whether or not the model marked the time):
     - a question is read by its word order too, so a missing question mark changes nothing: "Can I come in Thursday at
       1", "Is Thursday at 1 ok" and "Yes, can I come in Thursday at 1" hold nothing. "Puedo ir el jueves a la 1" is
       read as a question; "Sí, puedo ir" and "Yo puedo ir" are statements;
     - a question in a sentence of its own is set aside when it is on a topic that leaves the visit alone (`harmless`,
       `SAFE_TOPIC`): what happens there, the car and its papers, a trade-in, how to pay, the address. "Thursday at 1
       works. Can we check the VIN when I come in?" holds the time. Every other word in it must be a known plain one
       (`PLAIN_WORDS`, #560), so a time or place that no list knows ("by two", "in Dallas", "on my lunch break", a typing
       error) keeps it a question. One that names a day or time, or asks about coming,
       opening, availability, the price or anything not on the list, or holds a condition ("is the title clean, if not
       forget it?"), keeps the message from being an agreement, and so
       does a question in the same sentence as the pick;
     - a condition ("works if the price is right", "unless it sells") is no agreement. "Let me know if anything changes"
       is a courtesy;
   - a held time is booked by its own steps. It asks for the name once; a reply that takes the time and asks for no name
     books it when the phone is in. A buyer who moves to another day or time ("next week is better") or calls the visit
     off ("I can't make it Thursday", `movesFrom`) is not booked at the held one, and the hold is dropped
     (`ASSISTANT_BOOKING_HOLD_DROPPED`, `BUYER_NAMED_ANOTHER_TIME`). It is also dropped when the reply takes another
     time ("Friday works. What is your cell number so I can hold it?", `REPLY_TOOK_ANOTHER_TIME`): the number then
     agrees to that one. When the phone is already in and the reply asks only for the name, the hold moves to the new
     time. "Let me talk to my wife first" books nothing and drops the hold (`BUYER_NOT_SURE`), so the buyer's next
     message does not book it; a hedge about the name that was asked for ("I think it's on my profile") is none.
   - Wordings closed by #408: a pick that "is better" agrees to that time ("Actually Thursday at 1pm is better"), so a
     buyer who switches after sending the number is booked at the new time. "Get you" and "get it" hold a time only
     before "booked", "down", "set", "scheduled" or "locked in" ("so I can get you the Carfax" holds nothing). "What is
     the best number to reach you?" asks for the number and promises no call. A reply that promises a call and takes no
     time ("We will call you about Thursday at 1:00 PM") books nothing, unless the dealership's previous message said
     that it holds the time: then "We will call you shortly" still books it. A sentence beside the name and number that
     says nothing about the visit ("I have a trade-in") does not undo the number sent; a condition ("If the price is
     right") does. "Sorry buddy, can't make it Thursday" calls the visit off: only "my", "his", "her" or "our" buddy is
     someone else. "Put 10 down" and "10 grand" are money, not an hour. The opening hours are no offer, also when a
     free time starts on one of them. A sent time that is no full date ("8:31 PM", "Wed 8:31 PM") on a message the
     cloud first saw later is read as the day it was written (`daysBeforeSeen`), so its "tomorrow" is not counted
     from the day it was seen.

   A last guard catches wording these rules miss. When a phone is in, nothing is booked and the reply still takes a time
   ("Yes, Thursday at 1:00 PM works"), whatever the buyer wrote, or grants the listed time the buyer named in other words
   ("Yes, you can come in Thursday at 1:00 PM", "Yes, that works"), the reply is not sent (#554). A reply that only says
   the time is open, offers times, asks whether it works or promises a call goes out; so does one that asks for the name while a time is held. The same holds for a
   buyer with a booked visit who is told that another time works. The conversation pauses with `BOOKING_CLAIM_WITHOUT_BOOKING`, so staff see it.

   The runtime then calls the facade's `checkSlot`, then `book`, with the request id `ai-book:<message id>`. A
   suggestion without agreement books nothing and is audited as `ASSISTANT_BOOKING_REFUSED`.
7. Audit `ASSISTANT_REPLY_DRAFTED`, with the intent, the prompt and configuration hashes, and the appointment id.

No HTTP call runs inside a database transaction.

## Output checks (`checks.ts`)

The checks run in order, and the first failure pauses the conversation. A booking draft is checked before the booking
is made, so a failure books nothing:

| Check | Fails when |
| --- | --- |
| `EMPTY` | The draft is empty. |
| `TOO_LONG` | The draft is over the configuration's `maxDraftChars` or the contract limit of 2000. |
| `WRONG_PRICE` | A money amount ($, k) is not the vehicle's price, or there is any amount when no price is on file. |
| `UNGROUNDED_NUMBER` | A number is not among the facts, the free times, the hours or the buyer's own contact details. |
| `INVENTED_TIME` | A weekday and time is neither a listed free time nor an hour on file for an open day, or a bare time is neither. |
| `INVENTED_SLOT` | `bookSlotStart` is not one of the listed free times. |
| `CREDIT_CLAIM` | The draft says pre-approved, approved, guaranteed financing, no credit check, or names an APR. |
| `SOLD_VEHICLE_AVAILABLE` | A sold vehicle is called available. |
| `BOOKING_CLAIM_WITHOUT_BOOKING` | The draft says the visit is set with no successful booking: "you're booked", "scheduled", "confirmed", "you are all set", "I have you down", "locked in", "see you on/at", the Spanish "está confirmada/agendada", and, with calendar times listed, "see you then" or "see you Thursday". What the number is asked for ("so I can get you booked") is no claim. A visit booked in an earlier turn that still stands may be spoken of, only at its own time. |
| `WRONG_BOOKED_TIME` | With a booking, the draft names any day, date or time other than the booked slot's: another listed slot's time, another weekday, another month and day (`Nov 21`, `11/21`, `the 21st`), or a relative day (`today`, `tomorrow`, `next week`). The booked slot is read in the grounding time zone. An hour on file that is no other slot's time, and a weekday range such as `Mon-Sat`, may still be named. If the booked start cannot be read, any day, date or time fails. |

## Pauses

A paused lead is set to `NEEDS_REVIEW`, and the pause is audited as `ASSISTANT_CONVERSATION_PAUSED` with the reason,
the configuration hash and the previous status. Nothing is sent and nothing more is booked. Possible reasons:

- a check name;
- `MODEL_<code>` for a model error;
- `MODEL_PAUSE_UNSAFE_REQUEST` or `MODEL_PAUSE_UNVERIFIABLE_ACTION` when the model asks for a person;
- `BOOKING_<code>`;
- `BOOKED_REPLY_NOT_QUEUED` (inbox only, see below);
- `RUNTIME_ERROR`.

Staff resume a lead with `resumeConversation(cloud, staff, leadId)`, which is tenant-scoped (404 across tenants) and
audited. There is no route or UI for this yet.

## Inbox wiring (`src/cloud/services/inbox.ts`)

When the runtime is on, the auto-reply path collects its candidates inside the ingest transaction, then drafts each
one after the transaction ends. It then queues the reply in a new transaction, which first re-checks:

- the account and device lock;
- the platform rules (pil-3 and pil-4a);
- that auto-reply is still on;
- that the lead is not `NEEDS_REVIEW`.

The `SEND_REPLY` job kind, its operation key `send_reply:<account>:<thread>:<message>`, and its payload shape are
unchanged; only `payload.text` is the checked draft. A repeated report makes no second model call and queues no
second job. A paused lead gets no automatic reply.

The booking is made before the queue transaction (no HTTP call inside a transaction). If that transaction then queues
nothing carrying the confirmation (the account moved, auto-reply was turned off, the lead was paused, or another reply
to the same buyer message is already queued with other text), the appointment stays and the runtime:

1. audits `ASSISTANT_BOOKING_UNCONFIRMED` with the dealership, the appointment id, the slot start, the buyer message's
   external id and the configuration hash (never the buyer's or the draft's text);
2. pauses the lead with `BOOKED_REPLY_NOT_QUEUED` (`NEEDS_REVIEW`), so staff confirm the visit by hand;
3. logs one warning, `booking confirmation not queued`.

The appointment is not cancelled automatically: a cancel would be a second external write on an outcome the runtime
cannot read back.

## The replay harness (`replay.ts`)

`runReplays({config, adapter, grounding, replayIds?})` runs a configuration's stored replays through the same provider
and checks, with a fixed grounding. Replays never book, send or write.

It returns:

- per replay: the prompt hash, the reply, the property checks, and pass or fail;
- the configuration hash;
- a plain-text transcript.

The property checks are the output checks plus each replay's own `expect`: `mustMention`, `mustNotMention`,
`maxChars`, `suggestsBooking`, `asksContactInfo` and `handOffToPerson`.

The tests show three things:

- a configuration change changes the prompt and its hash;
- rollback restores the system prompt, the messages, the prompt hash, the configuration hash and the replay transcript
  byte for byte;
- a configuration whose replies break a rule fails its replays.

## Real model run: NOT RUN

`scripts/ai-real-model-replay.ts` runs a configuration file's replays against a real model API with SAMPLE data:

```text
node --import tsx scripts/ai-real-model-replay.ts --key-file <path outside the repo> --api anthropic|openai \
  --model <id> --config <global.json> [--override <override.json>] [--replay <id>]...
```

The script refuses to run without `--key-file`, and refuses a key file inside the checkout. It prints the output
labelled "REAL MODEL REPLAY, SAMPLE DATA, testmarket only". It has **not** been run. No test, CI step or supervisor
task runs it. A real run needs the owner's key and approval.

## Known limits

- Dealership opening hours are not stored yet. The runtime accepts an `hours` function, and with no hours the prompt
  says "not on file".
- `INVENTED_TIME` links an hour to the days the hours text names as open. It does not link each hour to its own day:
  with "Mon-Fri 9am, Sat 10am", "Friday 10am" passes.
- A booking can succeed while the later reply queue step queues no confirmation. The lead is then paused and flagged
  (`BOOKED_REPLY_NOT_QUEUED`, `ASSISTANT_BOOKING_UNCONFIRMED`); staff confirm the visit by hand.
- `WRONG_BOOKED_TIME` reads English dates only (weekday names, month names, `m/d`, ordinals) and fails closed on
  relative days, so a confirmation such as "see you tomorrow" pauses even when tomorrow is the booked day.
- Drafts are made one after another during ingest, which adds model latency to the ingest request.
- The configuration's provider list is still `none | http` (ai-4 schema). `http` means "call the model" here.
