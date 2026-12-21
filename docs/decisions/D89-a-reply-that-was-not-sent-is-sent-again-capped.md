# D89: A reply to a buyer that was not sent is sent again automatically, with the same text, a few times at most

- **ID:** D89
- **Date:** 2026-12-07
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-07
- **Source:** Owner, 2026-12-07 about 19:40Z (11:40 Pacific), answering a question in the session working on #374 (PR #375).

## Decision

The question read: "Trainer D's reply at 18:59Z failed without being sent, and the cloud never tries that buyer message
again; he stays unanswered until he writes again. The box fix is installed, but the cloud needs one of these. Today the
shared rule says 'not-sent with PRECONDITION_FAILED must not be retried automatically'. Which do you want?"

The owner chose **"Auto-resend, capped (Recommended)"**, whose description read: "On the next inbox reads the cloud
sends the SAME reply text again: at most 2 more tries per buyer message, only within 6 hours of the failure, still
inside the account's hourly/daily reply limits. No new model call, no new booking. Hands-off."

The other options were "Staff 'Send again' button" (keep the no-auto-retry rule) and "Both".

## As built (#374)

- `src/cloud/services/inbox.ts` `failedReplyToRetry`: when an inbox report shows a buyer message whose reply operation
  is FAILED, the cloud asks for it again (`requestOperation` with `reopenFailed`, audited as `OPERATION_REREQUESTED`) with
  the operation's own stored text. `MAX_REPLY_TRIES` = 3 tickets in all (the first and two more), only while the last
  ticket finished less than `REPLY_RETRY_HOURS` = 6 hours ago (the cloud's clock).
- A Facebook pilot account's retry goes through the same pilot gate and unattended policy as a first reply
  (`pilotReplyWork`): each try counts against the account's hourly and daily reply limits. No model call, no booking.
- Never for a reply that is VERIFIED, UNKNOWN (settled only by a read), queued or cancelled; never while the conversation
  is paused for staff (NEEDS_REVIEW) or the account is in review mode. A FAILED ticket provably sent nothing
  (FAILED_NOT_SENT, a lease that expired before begin-send, or a reconcile that found it absent), so this is not a blind
  retry of an action that may have happened.

This narrows the protocol's rule that a not-sent `PRECONDITION_FAILED` is not retried automatically
(`FINAL_NOT_SENT_REASONS`, `src/shared/protocol.ts`) for buyer replies only: the job itself still ends at once; the next
inbox read asks for a new ticket of the same operation. Listings, the planner and the scheduled sync are unchanged.

Origin: live job `job_0mxdmv3qw7fd0d3a977f62058` (Pilot Dealer, Founder B's account, 2026-12-07 18:59Z) ended
FAILED_NOT_SENT `FACEBOOK_REPLY_UNREADABLE:history_incomplete` before anything was typed; the box side was fixed in
`9d0811f`.
