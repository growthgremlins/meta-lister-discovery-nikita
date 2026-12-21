# D96: Start warm-up knows the Store is ready

- **ID:** D96
- **Date:** 2026-12-10
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-10
- **Source:** Owner (Founder B), 2026-12-10, answering the owner-decision digest in a Claude session on Founder B's computer
- **Part of:** #424 (its first "Done when" item). #424 stays open for the rest.

## Decision

The owner's answer, as recorded in that session (a summary, not a verbatim quote):

(a) Now: a tick-box on the dashboard Setup page. Start warm-up is refused until staff confirm, for that salesperson,
that the Store licence key is entered and the Store setting "Choose photos before filling" is off.
(b) The confirmation is stored per account, with who confirmed it and when.
(c) Accounts already warming up are not stopped.
(d) Later, with Founder A: the box reads the Store panel itself and reports it (worker code and a change to
`src/shared/protocol.ts` on both sides). That also catches a setting changed after the start.

## Notes and precedence

Why: on 2026-12-08 Salesperson C's warm-up was started while the Setup page showed "Ready to start", before the Store key
was typed and with "Choose photos before filling" on in his browser. Three jobs then stopped with
`STORE_LICENSE_NOT_ACTIVE` and three with `STORE_PHOTO_PICKER_ON`; nothing was sent, but each group used that day's posts
(#424). The cloud has no signal for the Store licence or the Store settings of a browser; `warmUpBlockers`
(`src/cloud/services/pilot-policy.ts`) cannot check them with what it has.

The tick-box is staff's word, not a reading. Until (d) is built, a setting changed after the start is caught only when a
job stops on it (the stop wording is #428). The tick-box is built in its own pull request; this file records the decision
only. The rest of #424 (the cause of the two other Store stops, and a good publish recorded as UNKNOWN) is not decided
here.
