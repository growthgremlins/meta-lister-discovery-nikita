# D54: The assistant writes like the GM's (the GM's) conversations, keeps two urgency lines, uses more examples and never counters an offer

- **ID:** D54
- **Date:** 2026-12-01
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D54; added in commit 2911ab9 (2026-12-01).

## Decision

**The assistant writes like the GM's (the GM's) conversations, keeps two urgency lines, uses more examples and never counters an offer.** Owner direction, 2026-12-01, in summary: (a) the assistant writes exactly like the GM's conversations; (b) the owner asked to add back the lines "We have a couple customers interested" and "It won't be here long at this price"; (c) raise the example limit; (d) never counter offers, approved by the owner. **Note, plainly: the two urgency lines in (b) are said without the assistant knowing whether they are true for that vehicle**. The owner's interactive session flagged this; the owner decided. As applied (doc-29): global assistant configuration version 1 carries 27 approved examples taken from the GM's exported conversations (names, phones, emails and links replaced) with `{{dealership_name}}`/`{{dealership_city}}` placeholders, and maxExamplesInPrompt 50. Nothing here loosens the price, credit, trade-in or booking rules (D52), switches on an automatic model reply or opens O01/O02.

## Notes and precedence

2026-12-01, owner in the interactive session meta-lister-platform, summarized above. Recorded by doc-29-cloud-b792864-assistant-on-record
