# Autonomous pilot: live acceptance procedure

**Status: every step on this page is NOT RUN.** This is the procedure for the AUTONOMOUS PILOT milestone at Pilot Dealer
Toyota of Fairview. It covers gates P1-P9 as recorded in `00_COMMAND_CENTER/PILOT_MILESTONES.md` (task doc-7). No step
has run on the G10, its VM, cloudhost, the deployed cloud, the Tailscale admin, real Facebook, real GHL or a real model.
Steps on those hosts are run only by session 98 (meta-lister-platform-2e, the only session that may use those hosts),
and only with the owner approvals listed for each gate.

Written by task e2e-4-autonomous-pilot-rehearsal on 2026-11-19. Its code gaps were updated by task
e2e-5b-autonomous-conversation-rehearsal on 2026-11-19, against staging/program 920e3d9, and again by task
e2e-5c-conversation-reply-rehearsal on 2026-11-19. That branch is cut from 920e3d9; lst-3 was checked against the later
staging/program. This page holds no key, token,
password, email address or phone number. Values appear as `<placeholders>`.

## Rules that apply to every gate
- **Evidence classes.** Never use one class in place of another:
  - **STUB:** scripts run against stub commands.
  - **SIMULATED:** testmarket, the fake Facebook, the fake GHL and the fake model.
  - **LIVE COMPONENT:** the real G10, the real extension, a real Facebook page read or a real GHL write.
  - **LIVE END TO END:** an approved listing, then an inquiry, then a reply, then a verified appointment.
- A gate passes only on evidence of its own class or higher. SIMULATED evidence is a prerequisite for a gate. It never
  passes one.
- Owner consent does not prove Meta's authorization. O01 and O02 stay EXTERNALLY_DEPENDENT, and every live result is
  reported against them.
- **UNKNOWN outcomes.** An outcome that is not known is UNKNOWN. Only a read settles it: VERIFY_OPERATION, or the GHL
  ledger's reads. No blind retries.
- **Session problems.** A logged-out, checkpoint or restriction page pauses the account (M10) and fails the gate in
  progress. No gate is passed by working around it.
- **Facebook selectors.** Every Facebook selector, path and phrase is UNVERIFIED until a supervised live run reads it.
- **Out of scope always:**
  - fingerprint spoofing or stealth patches
  - proxy or IP rotation
  - solving CAPTCHAs or other checks
  - input humanization
  - any way around a restriction or a site block
- **Before P3:** every live Facebook action needs the owner's pil-3 approval of the exact payload (D34, D35, D40). An
  approval is used up when its job is created (`consumePilotApproval`), so a rerun needs a new approval.
- The AUTONOMOUS PILOT starts only after SHIP READY (S1-S11) passes.

## Gate summary

| Gate | What it proves | Evidence class needed | Owner approvals needed | SIMULATED prerequisite | Status |
|---|---|---|---|---|---|
| P1 | 2-3 salespeople enrolled on site with written consent, sessions survive restarts | LIVE COMPONENT | O06 consent text; each salesperson's written consent; the on-site enrollment window | e2e.remote-sign-in-link, worker.restart-signin (SIMULATED) | NOT RUN |
| P2 | Approved vehicles reach the operator; assignments prevent duplicates across accounts | LIVE COMPONENT | The approved inventory list; a pil-3 approval per listing until P3 | cloud.pilot-policy, worker-fb.pilot-accounts (SIMULATED) | NOT RUN |
| P3 | Unattended policy turned on per account only after acceptance; ramp limits, account pause and dealership stop proven live | LIVE COMPONENT | The explicit activation of each account (D40) and its acceptance_ref | cloud.pilot-unattended-wiring (SIMULATED) | NOT RUN |
| P4 | A live inbox read names the right account, buyer, thread and listing | LIVE COMPONENT | The controlled inquiry and the live inbox read on that account | e2e.store-ui-inbox, fb-inbox.read (SIMULATED) | NOT RUN |
| P5 | A production AI reply is sent and verified by a read; no resend after UNKNOWN | LIVE COMPONENT | Trainer D's approved production instructions (D38); P3 activation of the account (the model reply runs only under the unattended policy; the pil-3 draft approval route is not built, see "Gaps") | e2e.store-ui-inbox, fb-inbox.reply, cloud.pilot-model-reply, e2e.autonomous-pilot-conversation (reply half: headless twin run on Windows, headed variant NOT YET RUN), all SIMULATED | NOT RUN |
| P6 | A real-model replay passes on the ACTIVE config; a config change and a rollback work | LIVE COMPONENT | The model choice after ai-3; Trainer D's approval of the instructions | cloud.ai-runtime, cloud.ai-config (SIMULATED) | NOT RUN |
| P7 | GHL contact, opportunity, appointment and stage on the real salesperson calendar, read back, no duplicate | LIVE COMPONENT | The real salesperson calendar and writes to it, beyond D33's synthetic test writes | e2e.ghl-testmarket (testmarket leads), cloud.ghl-pilot-lead-wall (Facebook pilot leads on the staff and runner paths), both SIMULATED. The AI booking of a Facebook lead is still walled (gap 2) | NOT RUN |
| P8 | A live retire of a sold vehicle verified by a read, or the containment procedure run once end to end (D41) | LIVE COMPONENT | The live retire of one approved listing (pil-3 approval), or the containment exercise | fb-retire, e2e.store-ui-inbox, cloud.planner-facebook-retire, worker-fb.retire-target (SIMULATED) | NOT RUN |
| P9 | Three days in a row of routine work with no manual step except exceptions | LIVE END TO END | P3 activation for each account; the owner's acceptance of the run | e2e.autonomous-pilot-conversation (SIMULATED): the reply half is built; the booking half waits for the D31 owner decision (gap 5). The listing half e2e-5a is NOT BUILT. A SIMULATED rehearsal never passes P9 | NOT RUN |

## Code gaps (found by e2e-4, updated by e2e-5b and e2e-5c on 2026-11-19)
e2e-4 found that its SIMULATED rehearsal (two accounts, Store-UI listing, inbox read, model reply asking for contact,
contact and slot, GHL contact, opportunity, appointment and stage, confirmation, faults without duplicates, pause, stop,
retire) could not be built from test files alone. It was split into e2e-5a (listing half) and e2e-5b (conversation
half). Status of each gap:

1. **Model reply on a Facebook account: CLOSED by pil-5a (f8b4cce), SIMULATED only.** A READY Facebook pilot account
   gets the model reply instead of the template only when all of these hold: `META_LISTER_REPLY_PROVIDER=model`,
   `META_LISTER_PILOT_MODEL_REPLY=enabled`, the unattended policy in effect for SEND_REPLY, an ACTIVE assistant config
   (D38), and no account pause, dealership stop or platform pause. The reply is the ordinary SEND_REPLY job with its
   attempt ledger and read-back. A message whose reply operation exists in any state but CANCELLED (UNKNOWN included)
   is never drafted again. A model failure sends nothing (no model text, no template) and pauses the lead. Evidence:
   `test/cloud.pilot-model-reply.test.ts`. Still open:
   - the pil-3 route (an owner approval bound to the exact draft) is not built. A SUPERVISED account gets no model reply.
   - the setting is read from the process environment at ingest. It is not in the startup checks or health.
2. **The GHL platform wall: PARTLY CLOSED by ghl-14 (f51299c), SIMULATED only.** With `META_LISTER_GHL_PILOT_LEADS=enabled`
   the wall admits a lead of a READY Facebook pilot account in the same tenant and dealership: the staff lead sync,
   availability, the staff booking and the GHL runner. The sandbox-link wall and D33 do not change. Evidence:
   `test/cloud.ghl-pilot-lead-wall.test.ts`. **Still open: an OPEN OWNER DECISION (D31). It blocks the booking half
   of the conversation rehearsal:**
   - The AI conversation cannot write to GHL for a Facebook lead. The conversation principal refuses every write call
     (`requestContactSync`, `requestOpportunityStage`, `book`, `cancelBooking`) for a lead that is not testmarket with
     `REAL_TRAFFIC_DISABLED` (`realTrafficRefusal` in `src/cloud/assistant/principal.ts`), unless it is opened with
     `realCustomerWrites: true`. No code sets that (`docs/specs/ASSISTANT_CONTRACT.md`). D31 says the GHL integration
     "stays disabled for real Marketplace traffic until the live workflow and AI policy are approved".
   - So on a Facebook pilot lead, a buyer who gives contact details gets no contact recorded
     (`ASSISTANT_CONTACT_CAPTURED` with outcome `REAL_TRAFFIC_DISABLED`). A buyer who agrees to an offered time gets no
     appointment: the turn pauses the lead `BOOKING_REAL_TRAFFIC_DISABLED` and no confirmation reply is sent
     (`PILOT_MODEL_REPLY_NOT_SENT`). This is a safety wall, and it holds even on the fake GHL. e2e-5c asserts it end to
     end through the cloud wiring (step 5 of `test/e2e.autonomous-pilot-conversation.test.ts`):
     - both write calls are refused and audited (`ASSISTANT_REAL_TRAFFIC_REFUSED` for `requestContactSync` and `book`);
     - the lead is paused NEEDS_REVIEW;
     - no SEND_REPLY job is made and nothing is sent at the fake Facebook;
     - the fake GHL receives no write request and no GHL ledger row is made for the lead. Only reads reach the fake
       GHL (the free slots in the prompt).
   - The owner decision needed: may the AI conversation write a GHL contact, opportunity, appointment and stage for a
     lead of a READY listed Facebook pilot account under the unattended policy? If yes, a new task adds an explicit
     setting, off by default, with its own failure and recovery tests and its own review. No task sets
     `realCustomerWrites` before that decision.
   - The ENGAGED sweep stays testmarket only. A pilot contact gets the `ml-testmarket` tag and the testmarket note.
3. **The Store-UI create needs a real screen.** Unchanged. `CREATE_LISTING` through the Store extension's own UI runs
   only on the headed harness: Linux with Xvfb and passwordless sudo (`test/e2e.headed-store-ui-operator.test.ts`). It
   cannot run on a Windows builder PC. This is e2e-5a's matter.
4. **Retire target in production: CLOSED by lst-3, SIMULATED only.** lst-3 is commit 6db0982, merged into
   staging/program as 04f3883 after 920e3d9.
   - The planner plans one RETIRE_LISTING for a published Facebook pilot listing whose vehicle is sold or gone. It does
     so only through the account's unattended policy for RETIRE_LISTING (daily ramp, active hours, pauses).
   - Without that policy the plan stays ACCOUNT_PLATFORM_GATED. Only a staff retire with a pil-3 single-use owner
     approval makes the job. Pauses and a stale feed hold the plan.
   - The cloud adds the published `vehicle` to a Facebook retire payload. The worker's production resolver
     (`payloadRetireTarget`) builds the retire target from that payload alone. A missing or mismatched target is
     refused before any click.

   Evidence: `test/cloud.planner-facebook-retire.test.ts`, `test/worker-fb.retire-target.test.ts`. Still open: every
   Facebook selector and phrase of the retire stays UNVERIFIED against live Facebook (gate P8). The e2e-5c branch is
   cut from 920e3d9, so its rehearsal does not retire.
5. **The conversation rehearsal: reply half BUILT by e2e-5c, SIMULATED only. Booking half OPEN (owner decision,
   D31).** `test/e2e.autonomous-pilot-conversation.test.ts` runs through the cloud's own wiring:
   - the real cloud HTTP server and a device paired over HTTP;
   - the worker's WorkerRunner with its journal and the Store-UI Facebook adapter;
   - the fake Facebook, the fake model and the fake GHL.

   One Facebook pilot account is on the UNATTENDED policy, with `META_LISTER_PILOT_MODEL_REPLY=enabled`,
   `META_LISTER_GHL_PILOT_LEADS=enabled` and an ACTIVE assistant config. The rehearsal starts from a listing published
   through the cloud ledger. That publish is a CREATE_LISTING reported VERIFIED over the device API, because the
   Store-UI create needs a real screen (gap 3). Steps, each counted at the fakes:
   - The scheduled inbox sync (D37) reads the buyer message. The model reply asking for contact is sent once and
     VERIFIED by read-back.
   - A worker restart mid-reply ends UNKNOWN. A later sync drafts nothing. Only a VERIFY_OPERATION read settles it,
     and the reply is sent once.
   - A cloud outage between the send and its report: the worker retries the report, never the send. VERIFIED once.
   - An account pause while the model drafts gives `PILOT_MODEL_REPLY_NOT_SENT` with `ACCOUNT_NOT_READY`. Nothing is
     sent and the scheduler skips the account. After resume, only the latest unanswered buyer message is drafted at
     the next sync (the inbox drafts only when the latest message is from the buyer).
   - The buyer gives a phone number and agrees to an offered slot: the D31 refusal described in gap 2.

   Harnesses:
   - a headless twin, run on Windows (targeted run, SIMULATED);
   - a headed variant through `headedDescribe`, NOT YET RUN (needs Linux, Xvfb and passwordless sudo).

   The booking half (GHL contact, opportunity, appointment and stage written once, confirmation reply sent once) goes
   where step 5 marks it, after the owner decides gap 2. e2e-5a (listing half) is a separate task.

Each still-open item is a safety rule or needs a real host. Each needs its own task, behind an explicit setting that is
off by default, with its own failure and recovery tests and its own review.

## Procedures (session 98, each NOT RUN)
Before each window session 98 records:
- the deployed release sha
- the gate
- the owner's approval text and time
- the accounts involved

Evidence is kept sanitized. It has no tokens, no cookies and no Supabase key, and it does not keep buyer contact
details beyond the record GHL already holds.

### P1: on-site enrollment (LIVE COMPONENT)
Approvals: the O06 consent text, each salesperson's written consent and the on-site window.
1. NOT RUN. For each of 2-3 salespeople, open the remote sign-in link from the dealership's own network, not from the
   tailnet or the owner's home (`docs/ops/REMOTE_SIGN_IN.md`). Use one clean profile per salesperson. Never share a
   profile.
2. NOT RUN. The salesperson signs in themselves. If a check or challenge page appears: stop, pause the account and
   record it. Never work around it.
3. NOT RUN. Restart the worker 3 times and reboot the host once. Every enrolled account must still be READY.
4. FAIL if any enrollment lacks written consent, any sign-in needed a bypass, any session was lost or any profile is
   shared.

### P2: approved vehicles and assignment (LIVE COMPONENT)
Approvals: the approved inventory list. Until P3, a pil-3 approval of each exact listing payload.
1. NOT RUN. Assign each approved vehicle to exactly one account (`assignPilotVehicle`). Assigning the same vehicle to a
   second account must be refused.
2. NOT RUN. For each approved listing: pil-3 preview, owner approval, one CREATE_LISTING through the Store-UI path
   (D35), then an independent read-back of the seller's list.
3. NOT RUN. Check that no vehicle is listed on two accounts and that no listing appears twice.
4. FAIL if an unapproved vehicle reaches the operator, a vehicle is assigned twice, or a duplicate listing appears.

### P3: unattended policy (LIVE COMPONENT)
Approval: the owner turns each account on explicitly, with its acceptance_ref (D40). Never before its acceptance tests
pass.
1. NOT RUN. Set each account's policy: allowed kinds, a day-1 daily ramp no higher than the owner's figure, active
   hours, and a replies-per-hour limit. Turn on `META_LISTER_PILOT_UNATTENDED=enabled` on the deployed cloud only in
   the approved window.
2. NOT RUN. Watch one planner day. Creates must stay within the ramp, and nothing may be queued outside the active
   hours.
3. NOT RUN. Pause one account. No new job may go to that account, and the other account must keep working. Then
   resume it.
4. NOT RUN. Use the dealership-wide emergency stop. No new job may go to any account of the dealership. Then resume.
5. FAIL if the policy is active before acceptance, a limit is exceeded, or a pause or stop does not stop work.

### P4: live inbox read (LIVE COMPONENT)
Approvals: the controlled inquiry (sent by a person the owner names, from their own account) and the inbox read on
that account.
1. NOT RUN. The named person sends one inquiry on one approved listing.
2. NOT RUN. One SYNC_INBOX on that account, through the worker's own browser on the account's own profile (D37).
3. NOT RUN. The cloud's lead must name the right account, buyer, thread and listing.
4. FAIL on a wrong account, buyer, thread or listing, or a logged-out, checkpoint or restricted page (the account
   pauses).

### P5: verified AI reply (LIVE COMPONENT)
Approvals: Trainer D's approved production instructions (D38). Until P3, a pil-3 approval of the exact reply text.
Precondition: gap 1 above is closed for the unattended route (pil-5a, SIMULATED only). Until P3, the pil-3 route
for a model draft is not built, so a supervised P5 run uses a staff reply with a pil-3 approval.
1. NOT RUN. The cloud drafts the reply from the ACTIVE config.
2. NOT RUN. One SEND_REPLY. A read of the thread must find the reply.
3. NOT RUN. If the outcome is UNKNOWN: VERIFY_OPERATION only. Never send again.
4. FAIL with no verification read, a reply in the wrong thread, a resend after UNKNOWN, or a reply from instructions
   Trainer D has not approved.

### P6: real-model replay and rollback (LIVE COMPONENT)
Approvals: the model choice after ai-3 and Trainer D's approval of the instructions.
1. NOT RUN. Run the replay (`src/cloud/assistant/runtime/replay.ts`) on the ACTIVE config with the chosen real model.
2. NOT RUN. Activate a changed config, check that the replay uses it, then roll back. The earlier config must be
   ACTIVE again.
3. FAIL if the replay fails, runs on a config that is not ACTIVE, or the rollback does not restore the earlier config.

### P7: GHL appointment on the real calendar (LIVE COMPONENT)
Approval: the real salesperson calendar and writes to it, beyond D33's synthetic test writes. Precondition: gap 2 above
is closed for the staff and runner paths (ghl-14, SIMULATED only). A booking made by the AI conversation also needs
gap 2's remaining wall opened (owner decision, D31).
1. NOT RUN. The buyer from P4 gives contact details and agrees to one offered free time.
2. NOT RUN. The GHL ledger writes a contact, an opportunity, an appointment and a stage. Each is read back.
3. NOT RUN. Any UNKNOWN write is settled by the ledger's reads, never by a second write.
4. FAIL with no read-back, a duplicate record, the wrong calendar, or any customer message that was not approved.

### P8: sold vehicle retired (LIVE COMPONENT)
Approval: a pil-3 approval of the live retire of one approved listing, or the containment exercise
(`docs/ops/SOLD_VEHICLE_CONTAINMENT.md`). Precondition for the retire route: gap 4 above (closed by lst-3, SIMULATED only).
1. NOT RUN. Mark the vehicle sold. Request the retire through the staff path with its pil-3 approval.
2. NOT RUN. One RETIRE_LISTING. A read must show the listing sold or gone. If the outcome is UNKNOWN: a read only,
   never a second click.
3. NOT RUN, the other route. Run the limited-pilot containment procedure once, end to end.
4. FAIL if a retire is counted as done without a read, a click is retried after UNKNOWN, or a sold vehicle stays
   listed with no containment.

### P9: three days of routine work (LIVE END TO END)
Approvals: P3 activation for each account and the owner's acceptance of the run.
1. NOT RUN. For three days in a row the system lists, reads, replies and books with no manual step. Exceptions go
   through the exception path only (account pause, NEEDS_REVIEW, attention items).
2. NOT RUN. Each day, check every business operation has exactly one external effect: one listing per vehicle, one
   reply per buyer message, one appointment per agreed time.
3. FAIL if any routine listing, reply or booking step is done by hand, or an exception is not handled through the
   exception path.
