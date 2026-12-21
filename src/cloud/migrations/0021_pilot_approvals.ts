// The Facebook pilot gate's owner approvals (program task pil-3-facebook-pilot-gate, owner instruction 2026-11-16).
// The task brief named this id inside the GHL range (0020-0029); 0021 was free. One row is one tenant admin's approval
// of one exact job payload (payload_sha256 = sha256 of the canonical JSON of the job payload, the same value as
// jobs.payload_hash) of one kind on the one pilot account named by META_LISTER_PILOT_FACEBOOK_ACCOUNT. An approval
// lives at most 60 minutes and is used once: the cloud sets used_job_id in the transaction that creates the job, and
// used_job_id is UNIQUE, so no approval ever covers two jobs. Nothing here stores message text: the hash only.
export const sql = `
CREATE TABLE pilot_approvals (
  approval_id        text PRIMARY KEY,
  tenant_id          text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id      text NOT NULL REFERENCES dealerships(dealership_id),
  account_id         text NOT NULL REFERENCES accounts(account_id),
  kind               text NOT NULL CHECK (kind IN ('CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY')),
  payload_sha256     text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  approved_by_actor  text NOT NULL,
  approved_at        timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  used_job_id        text UNIQUE REFERENCES jobs(job_id),
  used_at            timestamptz,
  CONSTRAINT pilot_approvals_expiry CHECK (expires_at > approved_at AND expires_at <= approved_at + interval '60 minutes'),
  CONSTRAINT pilot_approvals_used CHECK ((used_job_id IS NULL) = (used_at IS NULL))
);

CREATE INDEX pilot_approvals_unused ON pilot_approvals (account_id, kind, payload_sha256) WHERE used_job_id IS NULL;
`;
