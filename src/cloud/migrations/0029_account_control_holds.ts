// Take control holds (task liv-3-take-control, D44 part 2). A hold is an admin's durable claim on one salesperson
// account while they drive its browser through the full live view: the cloud hands that account no new job while a
// hold is active (jobs.ts claimJob). At most one open hold per account (the partial unique index). A hold is active
// while ended_at IS NULL, expires_at (started_at + 30 minutes at most) is in the future and the last input is younger
// than idle_seconds; the test is done in SQL against now(), so a cloud restart neither loses a hold nor stretches it.
// A lapsed hold is closed (ended_at, end_reason IDLE or MAX_DURATION) by the relay sweep or the next take control;
// Give back closes it with GIVE_BACK. Every start and end is audited (TAKE_CONTROL_STARTED / TAKE_CONTROL_ENDED).
export const sql = `
CREATE TABLE account_control_holds (
  hold_id       text PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  account_id    text NOT NULL REFERENCES accounts(account_id),
  device_id     text NOT NULL REFERENCES devices(device_id),
  staff_user_id text NOT NULL REFERENCES staff_users(user_id),
  view_id       text,
  started_at    timestamptz NOT NULL DEFAULT now(),
  last_input_at timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  idle_seconds  integer NOT NULL CHECK (idle_seconds > 0),
  ended_at      timestamptz,
  end_reason    text CHECK (end_reason IN ('GIVE_BACK', 'IDLE', 'MAX_DURATION')),
  ended_by      text,
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX account_control_holds_open ON account_control_holds (account_id) WHERE ended_at IS NULL;
CREATE INDEX account_control_holds_tenant ON account_control_holds (tenant_id, started_at DESC);
`;
