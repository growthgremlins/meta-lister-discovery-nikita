// The multi-account Facebook pilot and its unattended policy (program task pil-4a-pilot-accounts-policy, owner decision
// D40). Three tables, all with tenant and dealership ids:
//  - pilot_assignments: which pilot account may list which vehicle. At most one ACTIVE row per vehicle per dealership,
//    unless a row carries allow_duplicate (set only by a platform admin, with a note). Ending a row keeps it (ENDED).
//  - pilot_policies: one row per pilot account. mode SUPERVISED (the default: every change needs an owner approval of
//    its exact payload, pil-3) or UNATTENDED (the system principal may queue the allowed kinds within the limits).
//    UNATTENDED needs who turned it on, when, and acceptance_ref naming the passed acceptance evidence. daily_ramp is a
//    JSON list of per-day limits ({"CREATE_LISTING": 1} for day 1, ...; the last entry holds for later days); no
//    universal quota is built in (D11). Active hours are minutes of the day in the dealership's time zone.
//  - pilot_usage: one row per job the unattended policy let through, with the time the policy counted it at. The
//    daily and hourly limits count these rows.
// No message text and no secret is stored here.
export const sql = `
CREATE TABLE pilot_assignments (
  assignment_id    text PRIMARY KEY,
  tenant_id        text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id    text NOT NULL REFERENCES dealerships(dealership_id),
  vehicle_id       text NOT NULL REFERENCES vehicles(vehicle_id),
  account_id       text NOT NULL REFERENCES accounts(account_id),
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ENDED')),
  allow_duplicate  boolean NOT NULL DEFAULT false,
  note             text,
  assigned_by      text NOT NULL,
  assigned_at      timestamptz NOT NULL DEFAULT now(),
  ended_by         text,
  ended_at         timestamptz,
  CONSTRAINT pilot_assignments_duplicate_note CHECK (NOT allow_duplicate OR (note IS NOT NULL AND length(trim(note)) > 0)),
  CONSTRAINT pilot_assignments_ended CHECK ((status = 'ENDED') = (ended_at IS NOT NULL))
);

CREATE UNIQUE INDEX pilot_assignments_one_active ON pilot_assignments (dealership_id, vehicle_id)
  WHERE status = 'ACTIVE' AND NOT allow_duplicate;
CREATE UNIQUE INDEX pilot_assignments_active_pair ON pilot_assignments (account_id, vehicle_id) WHERE status = 'ACTIVE';

CREATE TABLE pilot_policies (
  account_id          text PRIMARY KEY REFERENCES accounts(account_id),
  tenant_id           text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id       text NOT NULL REFERENCES dealerships(dealership_id),
  mode                text NOT NULL DEFAULT 'SUPERVISED' CHECK (mode IN ('SUPERVISED', 'UNATTENDED')),
  allowed_kinds       text[] NOT NULL DEFAULT '{}'
                      CHECK (allowed_kinds <@ ARRAY['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY']::text[]),
  daily_ramp          jsonb NOT NULL DEFAULT '[]'::jsonb,
  replies_per_hour    integer NOT NULL DEFAULT 0 CHECK (replies_per_hour >= 0),
  active_from_minute  integer NOT NULL DEFAULT 540 CHECK (active_from_minute >= 0 AND active_from_minute < 1440),
  active_to_minute    integer NOT NULL DEFAULT 1080 CHECK (active_to_minute > active_from_minute AND active_to_minute <= 1440),
  activated_by        text,
  activated_at        timestamptz,
  acceptance_ref      text,
  updated_by          text NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pilot_policies_unattended CHECK (mode = 'SUPERVISED' OR (activated_by IS NOT NULL AND activated_at IS NOT NULL
    AND acceptance_ref IS NOT NULL AND length(trim(acceptance_ref)) > 0))
);

CREATE TABLE pilot_usage (
  usage_id       text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  account_id     text NOT NULL REFERENCES accounts(account_id),
  kind           text NOT NULL,
  job_id         text NOT NULL UNIQUE REFERENCES jobs(job_id),
  used_at        timestamptz NOT NULL
);

CREATE INDEX pilot_usage_account ON pilot_usage (account_id, kind, used_at);
`;
