// The unknown watch's admin cards (#369, owner decision D88).
//
// An UNKNOWN outcome never stops an account: only its own item waits. When one account's recent side-effect jobs end
// UNKNOWN too often, the cloud runs one automatic check per UNKNOWN job. A card asks a dealership admin to decide
// ("Pause this account" or "Keep going") when that check cannot settle the job:
// - CANNOT_CHECK: the check cannot settle this kind of job on this platform (UPDATE_LISTING on Facebook, #369 AC5);
// - CHECK_CANNOT_RUN: the account cannot run the automatic check now (unattended work off, or the account not READY);
// - CHECK_NOT_CONFIRMED: the automatic check (verify_job_id) ended without confirming what happened.
//
// One card per UNKNOWN job, ever: "Keep going" closes it and the watch never reopens it for the same job. Nothing here
// pauses anything by itself; PAUSED records that the admin pressed "Pause this account".
export const sql = /* sql */ `
CREATE TABLE unknown_watch_cards (
  card_id        text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  device_id      text NOT NULL REFERENCES devices(device_id),
  account_id     text NOT NULL REFERENCES accounts(account_id),
  job_id         text NOT NULL REFERENCES jobs(job_id),
  job_kind       text NOT NULL,
  reason         text NOT NULL CONSTRAINT unknown_watch_cards_reason CHECK (reason IN ('CANNOT_CHECK', 'CHECK_CANNOT_RUN', 'CHECK_NOT_CONFIRMED')),
  verify_job_id  text REFERENCES jobs(job_id),
  state          text NOT NULL DEFAULT 'OPEN' CONSTRAINT unknown_watch_cards_state CHECK (state IN ('OPEN', 'KEPT_GOING', 'PAUSED')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  resolved_by    text,
  CONSTRAINT unknown_watch_cards_one_per_job UNIQUE (job_id),
  CONSTRAINT unknown_watch_cards_resolved CHECK ((state = 'OPEN') = (resolved_at IS NULL) AND (resolved_at IS NULL) = (resolved_by IS NULL))
);
CREATE INDEX unknown_watch_cards_open ON unknown_watch_cards (dealership_id, created_at) WHERE state = 'OPEN';
CREATE INDEX unknown_watch_cards_account_open ON unknown_watch_cards (account_id) WHERE state = 'OPEN';
`;
