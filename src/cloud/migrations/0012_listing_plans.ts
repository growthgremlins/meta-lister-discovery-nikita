// The listing planner's state (program task lst-1a-planner-core). The brief named this migration 0011, but
// 0011_inventory_sync already holds that id. An applied id is never renumbered, so the planner takes 0012.
//
// - accounts_scope_key, listings_scope_key, business_operations_scope_key: unique (id, tenant_id, dealership_id) so
//   plan and policy rows can point at an account, listing or operation of their own tenant and dealership only. The
//   rows never change dealership, so the extra keys cost an index each and nothing else.
// - listing_policies: one row per dealership, created on first use with the defaults below. The numbers are
//   conservative placeholders, not measured safe quotas (D11: "no invented universal safe quotas", configurable after
//   measurements). The ramp is on by default: a new account starts at ramp_initial_daily_cap creates a day and gains
//   ramp_step every ramp_step_days, never above daily_create_cap_per_account. NULL ramp_initial_daily_cap turns it off.
//   round_robin_cursor is the account that took the last ROUND_ROBIN turn; it is a plain id, not a foreign key, so a
//   cursor at a removed account just restarts the turn order.
// - listing_plans: what the planner wants for a vehicle and why it has or has not happened. A HELD plan always names
//   its reasons (hold_reasons, codes from src/cloud/services/listing-planner/eligibility.ts); a QUEUED, DONE or FAILED
//   plan names the account, listing and business operation that carry the work. CANCELLED and SUPERSEDED plans keep
//   the reasons they last had. At most one open plan (PROPOSED, HELD or QUEUED) exists per vehicle, intent and account,
//   where a plan still looking for an account counts as the account ''.
export const sql = /* sql */ `
ALTER TABLE accounts ADD CONSTRAINT accounts_scope_key UNIQUE (account_id, tenant_id, dealership_id);
ALTER TABLE listings ADD CONSTRAINT listings_scope_key UNIQUE (listing_id, tenant_id, dealership_id);
ALTER TABLE business_operations ADD CONSTRAINT business_operations_scope_key UNIQUE (operation_id, tenant_id, dealership_id);

CREATE TABLE listing_policies (
  dealership_id                 text PRIMARY KEY,
  tenant_id                     text NOT NULL REFERENCES tenants(tenant_id),
  assignment_strategy           text NOT NULL DEFAULT 'LEAST_LOADED' CONSTRAINT listing_policies_strategy
                                  CHECK (assignment_strategy IN ('LEAST_LOADED', 'ROUND_ROBIN', 'PINNED')),
  pinned_account_id             text,
  listings_per_vehicle          integer NOT NULL DEFAULT 1 CHECK (listings_per_vehicle BETWEEN 1 AND 10),
  max_open_listings_per_account integer NOT NULL DEFAULT 10 CHECK (max_open_listings_per_account BETWEEN 0 AND 1000),
  daily_create_cap_per_account  integer NOT NULL DEFAULT 2 CHECK (daily_create_cap_per_account BETWEEN 0 AND 100),
  ramp_initial_daily_cap        integer DEFAULT 1 CHECK (ramp_initial_daily_cap BETWEEN 0 AND 100),
  ramp_step                     integer NOT NULL DEFAULT 1 CHECK (ramp_step BETWEEN 0 AND 100),
  ramp_step_days                integer NOT NULL DEFAULT 7 CHECK (ramp_step_days BETWEEN 1 AND 365),
  round_robin_cursor            text,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (pinned_account_id, tenant_id, dealership_id) REFERENCES accounts(account_id, tenant_id, dealership_id),
  CONSTRAINT listing_policies_pinned_named CHECK (assignment_strategy <> 'PINNED' OR pinned_account_id IS NOT NULL)
);
CREATE INDEX listing_policies_tenant ON listing_policies(tenant_id);

CREATE TABLE listing_plans (
  plan_id         text PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id   text NOT NULL,
  vehicle_id      text NOT NULL,
  account_id      text,                 -- NULL while the plan has no account
  listing_id      text,                 -- set once the plan is queued
  intent          text NOT NULL CONSTRAINT listing_plans_intent CHECK (intent IN ('CREATE', 'UPDATE', 'RETIRE')),
  state           text NOT NULL CONSTRAINT listing_plans_state
                    CHECK (state IN ('PROPOSED', 'HELD', 'QUEUED', 'DONE', 'CANCELLED', 'FAILED', 'SUPERSEDED')),
  hold_reasons    jsonb NOT NULL DEFAULT '[]'::jsonb,
  operation_id    text,
  vehicle_version integer,              -- the vehicle version the plan was queued for
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  queued_at       timestamptz,
  finished_at     timestamptz,
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  FOREIGN KEY (vehicle_id, tenant_id, dealership_id) REFERENCES vehicles(vehicle_id, tenant_id, dealership_id),
  FOREIGN KEY (account_id, tenant_id, dealership_id) REFERENCES accounts(account_id, tenant_id, dealership_id),
  FOREIGN KEY (listing_id, tenant_id, dealership_id) REFERENCES listings(listing_id, tenant_id, dealership_id),
  FOREIGN KEY (operation_id, tenant_id, dealership_id) REFERENCES business_operations(operation_id, tenant_id, dealership_id),
  -- hold_reasons is an array; a HELD plan names at least one reason and a plan with work in hand names none.
  CONSTRAINT listing_plans_hold_reasons CHECK (
    CASE WHEN jsonb_typeof(hold_reasons) = 'array'
      THEN (state <> 'HELD' OR jsonb_array_length(hold_reasons) > 0)
       AND (state NOT IN ('PROPOSED', 'QUEUED', 'DONE', 'FAILED') OR jsonb_array_length(hold_reasons) = 0)
      ELSE false END
  ),
  CONSTRAINT listing_plans_work_named CHECK (
    state NOT IN ('QUEUED', 'DONE', 'FAILED')
    OR (account_id IS NOT NULL AND listing_id IS NOT NULL AND operation_id IS NOT NULL AND queued_at IS NOT NULL)
  ),
  CONSTRAINT listing_plans_finished CHECK ((state IN ('DONE', 'FAILED', 'CANCELLED', 'SUPERSEDED')) = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX listing_plans_one_open ON listing_plans(vehicle_id, intent, (COALESCE(account_id, '')))
  WHERE state IN ('PROPOSED', 'HELD', 'QUEUED');
CREATE INDEX listing_plans_dealership ON listing_plans(dealership_id, state);
CREATE INDEX listing_plans_tenant ON listing_plans(tenant_id, state);
CREATE INDEX listing_plans_operation ON listing_plans(operation_id) WHERE operation_id IS NOT NULL;
`;
