# D101: A question never agrees to a visit time; a clear pick beside a question about the visit does

- **ID:** D101
- **Date:** 2026-12-15
- **Status:** Current
- **Source:** Founder B, 2026-12-15, asked "Go with both proposed rules in issue #554?"; the answer: "Yes, both".
- **Answers:** #554 (found while fixing #548 and #550).

## Decision

1. **A question never counts as a yes, with or without its question mark.** "Can I come in Thursday at 1" holds and books
   nothing, like "Can I come in Thursday at 1?". The cost Founder B accepted: some of these buyers do mean yes, and they go to
   staff instead of being booked.
2. **A clear pick beside a question only about what happens at the visit holds the time.** "Thursday at 1 works. Can I test
   drive it when I come in?" takes the time in a sentence of its own; the VIN, a test drive, the paperwork or what to bring
   leaves it as it is. A question that could change the time, or whether the buyer comes, still holds nothing.

## How the build reads it (engineering choices, not Founder B's words)

Founder B's standing line for this path: a wrong booking is worse than a missed one, so an unclear wording holds nothing.

- "Yes, can I come in Thursday at 1" is a question.
- A pick and a question in one sentence ("Thursday at 1 works, do you take trades") hold nothing, as with the question mark.
- The question beside the pick must be on a known topic: the visit, the car and its papers, a trade-in, how to pay, the
  address. Any other ("Can I think about it?", "Is the price negotiable?") holds nothing.
- Spanish has no word order of its own for a question. "Puedo ir el jueves a la 1" is read as a question; "Sí, puedo ir" and
  "Yo puedo ir" are statements. "Está bien el jueves a la 1" may be either and holds nothing; "Está bien, el jueves a la 1"
  holds.
- A condition ("Thursday at 1 works if the price is right") holds nothing. It held the time before.
- With the number on file, a reply that grants a listed time the buyer asked for and books nothing is not sent; staff get
  the chat.

The rule in full: `docs/specs/AI_RUNTIME.md`, "One turn", step 6. Tests: `test/cloud.ai-runtime-agreed-time.test.ts`.
