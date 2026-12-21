// FIXTURE (task rel-2-upgrade-migration-compat): src/cloud/migrations/0002_enrollment.ts exactly as it was at commit 6f6b6ea,
// the release cloudhost runs (image meta-lister-pilot:6f6b6ea). Copied with git show 6f6b6ea:src/cloud/migrations/0002_enrollment.ts.
// Never edit the SQL below: it is the old schema an upgrade starts from. The test pins its sha256.

// Remote sign-in sessions (acceptance gate B). The salesperson signs in to their own assigned browser from the
// dashboard. Only the session's state lives here: screen pictures and keystrokes are relayed, never stored.
// accounts.status gains ENROLLING. Its CHECK came from an unnamed column constraint in 0001, which PostgreSQL (and
// PGlite, the same code) names <table>_<column>_check. Dropping it by name means a wrong name fails this migration
// loudly instead of silently keeping the old rule.
export const sql = /* sql */ `
ALTER TABLE accounts DROP CONSTRAINT accounts_status_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_status_check
  CHECK (status IN ('PENDING_ENROLLMENT', 'ENROLLING', 'READY', 'NEEDS_ATTENTION', 'DISABLED'));

CREATE TABLE enrollment_sessions (
  enrollment_id            text PRIMARY KEY,
  tenant_id                text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id            text NOT NULL REFERENCES dealerships(dealership_id),
  account_id               text NOT NULL REFERENCES accounts(account_id),
  device_id                text NOT NULL REFERENCES devices(device_id),
  requested_by             text NOT NULL REFERENCES staff_users(user_id),
  state                    text NOT NULL CHECK (state IN ('REQUESTED', 'ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED')),
  prior_status             text NOT NULL,  -- the account's status before this session; given back if the browser was never opened
  prior_status_reason      text,
  viewer_ticket_hash       text,           -- sha256 of the one unused viewer ticket; the ticket itself is never stored
  viewer_ticket_user_id    text REFERENCES staff_users(user_id),
  viewer_ticket_expires_at timestamptz,
  expires_at               timestamptz NOT NULL,  -- REQUESTED: pickup deadline. ACTIVE: the cloud's hard end.
  created_at               timestamptz NOT NULL DEFAULT now(),
  started_at               timestamptz,
  ended_at                 timestamptz,
  end_reason               text
);
-- One controller at a time (blueprint B05): at most one open sign-in per account.
CREATE UNIQUE INDEX enrollment_one_open_per_account ON enrollment_sessions(account_id) WHERE state IN ('REQUESTED', 'ACTIVE');
-- At most one live screen per dealership computer until the G10 numbers say more fit (O05).
CREATE UNIQUE INDEX enrollment_one_open_per_device ON enrollment_sessions(device_id) WHERE state IN ('REQUESTED', 'ACTIVE');
`;
