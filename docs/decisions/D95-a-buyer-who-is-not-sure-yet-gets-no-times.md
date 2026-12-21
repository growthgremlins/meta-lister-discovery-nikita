# D95: A buyer who is not sure yet gets no times, only "No worries. It is still available right now."

- **ID:** D95
- **Date:** 2026-12-10
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-10 (Pacific)
- **Source:** Owner, after the first real buyer on Founder B's account (Buyer 1, 2016 Toyota RAV4 LE); issue #425
- **Amends:** D93 (b): the buyers who are offered no time now include one who is not sure yet.

## Decision

The owner's direction, about the live chat in which Buyer 1 answered two offered times with "Maybe, I'll get back to you on
that" and the assistant offered the same two times again, in summary: at that point the assistant should have said no
worries, that a post still up means the car is still available, and to ask any questions.

Claude flagged that "if the post is up that means it is still available" is not true while sold take-downs are off for
both accounts: a sold car's post stays up on Facebook. It offered "No worries. It is still available right now. If you have
any questions, let me know." instead. The owner approved building it.

(a) Until a time is agreed, a buyer who says they are not sure yet, will let us know, want to think about it or will get
back to us is offered no time and asked nothing more.
(b) The reply is "No worries. It is still available right now. If you have any questions, let me know." when the car is
still available in inventory, and "No worries. If you have any questions, let me know." when it is sold or not verified.
(c) A question in the same message is answered first; still no time.

## Notes and precedence

Where it lives: prompt rule 13 and rule 6 (`src/cloud/assistant/runtime/prompt.ts`), and the configuration version 2 text
(`docs/specs/ASSISTANT_INSTRUCTIONS.md`). Trainer D owns the wording (D38). Once sold take-downs are on, the owner's own
sentence ("if the post is up, it is still available") becomes true and may replace (b). Going live needs a founder's yes
(D86).
