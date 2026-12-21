# Operational evidence

Records of the product's operational flows, exported from one run of this repository's discovery environment.

## Where these records come from

- **Source:** one run of `npm run discovery` in a clean clone of this repository, on 2026-12-16, on Linux (x86-64,
  4 CPUs) with Node.js 22. The transcript is [run-transcript.txt](run-transcript.txt); the run's dashboard password is
  replaced with `<REDACTED:PASSWORD>`.
- **Testmarket only.** Every salesperson account is a testmarket account served on `127.0.0.1`. No Facebook account,
  real dealership, buyer or salesperson is involved. Buyers are named "Synthetic Buyer N", and the vehicles come from
  a synthetic website.
- **How they were exported:**
  - The JSON files come from the dashboard's admin API (`/v1/admin/...`), read right after the run.
  - The worker's own screenshots were copied from the run's temp folder.
  - Paths inside the records (`/tmp/dreidas-discovery/...`) are on the machine that made them.
- **One step was done by hand after the run:** a reply written by staff on the Replies page, as you can do yourself
  (see the table below).
- **Real jobs and synthetic history.** The files in `jobs/` are jobs this run created, and the cloud and the box worker
  executed them on testmarket. The synthetic history that the run adds at the end (`scripts/discovery/seed.ts`) is not
  in this folder, with one exception: `jobs/product-checks-of-seeded-rows.json` lists what the product's own
  uncertain-post watch did with the two seeded uncertain posts after the seed. It checked each on testmarket, found
  it absent, and posted it again; these jobs are real, and their payloads still carry the seed's marker.
- **Tests:** the files in `tests/` are verbose outputs of test files that cover the flows this environment cannot run
  live (no model key, no GoHighLevel account, no facebook.com). They run against fake servers. The checkout path in them
  is replaced with `<repo>`.

## Index

| Flow | Files |
|---|---|
| Publish, verified on the page | [jobs/publish-verified.json](jobs/publish-verified.json), [screenshots/worker/publish-verified.png](screenshots/worker/publish-verified.png) |
| Publish cut off mid-send: `UNKNOWN`, then reconciled by a check | [jobs/publish-uncertain-then-reconciled.json](jobs/publish-uncertain-then-reconciled.json), [jobs/publish-uncertain-reconcile-check.json](jobs/publish-uncertain-reconcile-check.json) |
| Publish refused before sending: testmarket asked for a security check and signed the browser out | [jobs/publish-refused-at-security-check.json](jobs/publish-refused-at-security-check.json), [accounts.json](accounts.json) |
| Inbox read, verified, with new buyer messages | [jobs/inbox-read-with-new-messages.json](jobs/inbox-read-with-new-messages.json), [jobs/inbox-read-verified.json](jobs/inbox-read-verified.json) |
| Inbox read failed: the connection to testmarket was cut for each inbox page | [jobs/inbox-read-not-verified.json](jobs/inbox-read-not-verified.json) |
| Buyer message, then the fixed first reply sent from the salesperson's browser | [jobs/reply-fixed-first-reply-sent.json](jobs/reply-fixed-first-reply-sent.json), [screenshots/worker/reply-fixed-first-reply-sent.png](screenshots/worker/reply-fixed-first-reply-sent.png) |
| Buyer message to a review-mode salesperson: no AI draft (no model key), then staff write the reply and press Send | [screenshots/dashboard/replies-card-before-send.png](screenshots/dashboard/replies-card-before-send.png), [jobs/reply-written-by-staff-sent.json](jobs/reply-written-by-staff-sent.json), [screenshots/worker/reply-written-by-staff-sent.png](screenshots/worker/reply-written-by-staff-sent.png) |
| The leads this run's buyer messages created | [conversations/leads-of-this-run.json](conversations/leads-of-this-run.json) |
| AI-drafted replies, the review queue, booking replies | Not live here (no model key): [tests/cloud.ai-runtime.txt](tests/cloud.ai-runtime.txt), [tests/cloud.reply-review.txt](tests/cloud.reply-review.txt), [tests/cloud.reply-booking-review.txt](tests/cloud.reply-booking-review.txt) |
| Worker killed and restarted, cloud restarted on the same data | [run-transcript.txt](run-transcript.txt) (the recovery drill lines), [jobs/all-jobs-of-this-run.json](jobs/all-jobs-of-this-run.json) |
| `UNKNOWN` outcomes settled later | [tests/cloud.unknown-settle.txt](tests/cloud.unknown-settle.txt), [jobs/product-checks-of-seeded-rows.json](jobs/product-checks-of-seeded-rows.json) |
| Inventory sync, success and failure (a second website that does not answer) | [inventory/sync-runs-of-this-run.json](inventory/sync-runs-of-this-run.json), [inventory/sources.json](inventory/sources.json) |
| Appointment booking in GoHighLevel | Not live here (no GHL account): [tests/cloud.ghl-booking.txt](tests/cloud.ghl-booking.txt). The dashboard's Appointments page shows synthetic appointments |
| Live view of a salesperson's browser (watch only) | [screenshots/dashboard/live-view-testmarket.png](screenshots/dashboard/live-view-testmarket.png) |
| Take control of a salesperson's browser | Granted, but not usable on testmarket: input is passed only to facebook.com pages, and the picture goes blank elsewhere ([screenshots/dashboard/take-control-not-facebook.png](screenshots/dashboard/take-control-not-facebook.png)). Tested: [tests/cloud.take-control.txt](tests/cloud.take-control.txt) |
| Box and account health after the run | [health.json](health.json), [accounts.json](accounts.json) |
| Every job this run created | [jobs/all-jobs-of-this-run.json](jobs/all-jobs-of-this-run.json) |

## Reproduce

1. Run `npm run discovery`. The transcript lists the job and sync-run ids of each flow. Open them in the dashboard
   (Jobs, Inventory) or through the admin API.
2. The staff reply: on the dashboard's **Replies** page, take a card that says "No draft", write a reply and press
   **Send**. The job appears on the Jobs page. The worker sends the reply on testmarket.

The admin API needs a bearer token from `POST /v1/admin/login`, using the e-mail and password the run prints.
