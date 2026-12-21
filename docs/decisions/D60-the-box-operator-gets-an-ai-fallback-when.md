# D60: The box operator gets an AI fallback

- **ID:** D60
- **Date:** 2026-12-03
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D60; added in commit 0567d01 (2026-12-03).

## Decision

**The box operator gets an AI fallback.** When a scripted step on Facebook's create form cannot find the control it expects, the operator may ask a vision model (OpenAI, the owner's key) what to do next instead of stopping the job. Context: on 2026-12-03 five live create attempts on the first pilot account stopped, two of them at the Location step (STORE_LOCATION_NOT_FOUND), a step proven only on the fake Facebook. Session asked the owner to choose between (1) keeping the script and saving a picture at every stop, and (2) 'Add an AI fallback. When a scripted step can't find what it expects, a model looks at the screen and picks the control ... it means sending pictures of the salesperson's Facebook screen to a model, so it needs your decision'. Owner, in summary: expected an AI operator that reasons on the fly rather than only hard-coded actions, then chose to add an AI fallback, with an env file for the owner's OpenAI API key. Engineering reading (the session's, not the owner's words), built as `operator-ai-assist`: (a) first use is the Location step only; other steps need their own build. (b) The model only proposes one small action at a time by naming a control from a numbered list; plain code on the box decides (src/worker/adapters/operator_assist.ts): only on the create-listing page, never on a sign-in, checkpoint, CAPTCHA or password page (D24 unchanged: blocked access is never worked around), only the Location control and its own suggestion list, never Publish or Next, the only text typed is the dealership's saved city, a suggestion must name the same town, and 'done' counts only after a suggestion was picked and the control shows the town; the pre-publish check reads that control again. (c) Any doubt, refusal, error or more than 8 answers stops the job with the same code as before. (d) The key lives only on the cloud (a file in the model credential folder); the box never holds it. A picture of the create form and the list of its controls go to OpenAI for each question; the cloud keeps no picture; the box keeps every picture, control list and answer in its evidence folder. (e) Off unless META_LISTER_OPERATOR_ASSIST=enabled on both the cloud and the box. (f) Out-of-scope methods stay out of scope: no stealth, no fingerprint or input disguise, no CAPTCHA solving, no proxy rotation. Owner consent does not prove Meta's authorization; O01/O02 unchanged.

## Notes and precedence

2026-12-03, owner in the box-2 live-run session, summarized above. Doc: `docs/ops/OPERATOR_ASSIST.md`. Tests: `test/worker.operator-assist.test.ts`, `test/cloud.operator-assist.test.ts`
