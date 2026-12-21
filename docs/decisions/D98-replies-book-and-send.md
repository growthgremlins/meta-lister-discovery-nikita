# D98: Replies book a visit only through a person's approval ("Book and send"), off by default, per account

- **ID:** D98
- **Date:** 2026-12-12
- **Status:** Current
- **Status in the original record:** owner decisions and requirements recorded in issue #482, 2026-12-12; the name and
  cell direction given in the #482 build session the same day
- **Source:** Owner, 2026-12-12: the directive, the approval ("Proceed with implementation"), decisions D-a, D-b and
  D-c and requirements 1 to 7, all in the body of issue #482; and the direction on the buyer's name and cell number
- **Answers:** #482 (Replies: book a visit through the person's approval). Built in PR #487.

## Decision

The directive (quoted from #482): "Prepare the GHL appointment workflow for compatibility with individual human
approval." The standing rules it keeps:

- "No customer should receive a booking confirmation for an appointment that has not been successfully booked."
- "Keep automatic CRM writes and booking side effects disabled in REVIEW until an appropriate approval workflow is
  implemented and validated."

The owner's decisions (quoted from #482, "Owner decisions (2026-12-12, decided)"):

- **D-a: yes.** "AI drafts in REVIEW offer actual free appointment times read from GHL."
- **D-b: yes.** "The button is "Book and send"."
- **D-c:** "off by default, behind a feature switch with **separate account-level control** (per account, not per
  dealership). Rollout order:
  1. the isolated home development environment, with a **dedicated GHL test calendar**;
  2. then Founder B's account;
  3. then Salesperson C's."
- "**The whole appointment workflow is handled on the Replies page.**"

The added requirements (quoted from #482, "Added owner requirements (2026-12-12; they refine step 4)"):

1. "**Validate before any write:** the approved confirmation text must name exactly the proposed slot's weekday, date
   and time. This uses the `checks.ts` booking checks on the final, possibly edited, text, with the proposal's slot
   standing in for the booking. No other time may appear. All of this happens **before** any CRM or booking write,
   including the contact."
2. "**Recheck before booking:**
   - **latest message:** if a buyer message newer than the agreeing one has arrived, the proposal goes STALE, with no
     write;
   - **availability:** the slot is read again through `availability`; if it is not free, the draft goes
     `BOOKING_FAILED` (SLOT_TAKEN), with no write."
3. "**Verify independently before the confirmation:** after `bookAppointment` returns BOOKED, the appointment is read
   again by its id, and its calendar, start time and contact must match. The SEND_REPLY is queued only after that read
   matches."
4. "**Booked but the confirmation failed:**
   - the verified appointment stays, and the draft stays BOOKED with the appointment id;
   - the SEND_REPLY recovers through the ordinary path (UNKNOWN is reconciled; FAILED, or definitely absent, re-queues
     the same operation with the same approved text, #473/#483);
   - a second "Book and send" on a BOOKED draft never books again (the request id is the draft id, and
     `bookAppointment` replays it); it only recovers the message."
5. "**The salesperson gets an SMS after a verified booking** (`afterVerifiedBooking`, with the existing routes)."
6. "**Training:** the draft keeps the AI's proposal (slot and text), the person's final text and any change to it, and
   the outcome (BOOKED, BOOKING_FAILED with its reason, STALE, SKIPPED, and the send result). Founder B's #471 export
   (PR #479) can add these fields in a follow-up; #482 does not edit #479's files."
7. "**Reuse, do not rebuild:** `ghl/booking.ts` (`availability`, `bookAppointment`), calendar routing
   (`ghl/routes.ts`), the booking ledger (`ghl/ledger.ts`), `ghl/after-booking.ts`,
   `assistant/runtime/conversation.ts` and `checks.ts`, and `reply-drafts.ts`. AUTO is unchanged."

The switch (quoted from #482): "`accounts.review_booking`, boolean, **default false**, in migration 0055. It is set on
the dashboard by an admin, per account, and audited. With it off, REVIEW behaves exactly as on main today
(`BOOKING_NOT_IN_REVIEW`)."

The buyer's name and cell number (owner, 2026-12-12), in summary: continue #482 with the existing approach: ask naturally for
the buyer's name and cell number only when missing, explain that they are needed to arrange the appointment, and do not
ask again for details already given.

## Notes and precedence

- Where these decisions and requirements differ from the design written in #482, they win (as #482 says).
- Built in PR #487 and not deployed. The switch is off for every account. Turning it on for any account is a separate
  owner step, in the D-c order: the home development environment with a dedicated GHL test calendar first, then
  Founder B's account, then Salesperson C's.
- Not in scope (#482): changing AUTO, a staff-chosen other time on the card, and cancelling or moving a booking from the
  Replies page.
- The name and cell direction keeps the existing way of asking (D65's booking order, #361): the prompt's rules 5 and 8
  and the held-time words (`assistant/runtime/prompt.ts`). They now say to ask only for the name or cell number the
  buyer has not given yet, to say briefly that it is needed to hold the time and set up the appointment, and never to
  ask again for one already given (an invalid number is still asked for once more). The prompt is one text for every
  mode, so this applies to AUTO as well as REVIEW. The prompt knows only whether a phone is on file; the model reads
  the name from the conversation. No new detection was added.
- How it works (states, order, switch, the card): `docs/subsystems/cloud.md`, "Book and send (REVIEW)". Tests:
  `test/cloud.reply-booking-review.test.ts`.
