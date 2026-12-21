# D38: AI ownership split: Trainer D owns the sales behaviour, engineering owns the runtime

- **ID:** D38
- **Date:** 2026-11-18
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D38; added in commit 39d60b9 (2026-11-18).

## Decision

**AI ownership split.** Trainer D owns the sales behaviour, the training examples and the approval of the production sales instructions. Engineering owns building and operating the cloud-side production AI runtime, its secure integration and its tests. D28 isolation stays: nothing under `src/` imports the training application; training data reaches production only through a separate, reviewed export/import into versioned production configuration. The training database is on Trainer D's Mac and is not assumed to be accessible: engineering builds with synthetic or starter examples. The production model is chosen after a grounded comparison of the available options; model-independent work does not wait for it

## Notes and precedence

2026-11-18, owner in conversation (interactive session meta-lister-platform-ed), in summary: Trainer D owns the sales behaviour, training examples and approval of the production sales instructions; engineering owns building, operating, integrating and testing the cloud-side production AI runtime; D28 isolation stays (src/ never imports the training application); data moves by a separate reviewed export/import into versioned production configuration; the training database on Trainer D's Mac is not assumed accessible; and a grounded comparison of model options comes before choosing one. Precedence: refines D25's exclusion of AI qualification and conversation training (for this pilot the production AI runtime is built) and the owner's 2026-11-16 rule into this ownership split. That rule is given here as a paraphrase, not as the owner's words: Trainer D must provide the production AI (recorded 2026-11-16; the exact words are not on record). D38 splits it: Trainer D provides the behaviour and approves the instructions, engineering provides the runtime. D28 still chooses the training model only, not the production model. No local LLM and no fine-tuning. No production AI reply goes to a real buyer before Trainer D's approved instructions are ACTIVE and the reply gate passes. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
