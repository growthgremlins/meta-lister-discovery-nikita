// Pause and resume of unsafe work (program task ops-3-pause-controls). Operators stop work fast for one dealership or
// for the whole platform, and resume it when conditions are restored (src/cloud/services/controls.ts).
//
// - work_controls: one row per pause. resumed_at IS NULL means the pause is in force; resuming closes the row, so the
//   table is also the history of who paused what, when and why. A DEALERSHIP row names its tenant and dealership (a
//   composite foreign key, so a row can only point at a dealership of its own tenant); the PLATFORM row names neither,
//   because it belongs to no tenant. At most one open pause per dealership and one open platform pause exist, so
//   pausing a paused scope can never add a second row.
// - With no row in the table nothing is paused, so every existing dealership keeps working exactly as before.
export const sql = /* sql */ `
CREATE TABLE work_controls (
  control_id    text PRIMARY KEY,
  scope         text NOT NULL CONSTRAINT work_controls_scope CHECK (scope IN ('PLATFORM', 'DEALERSHIP')),
  tenant_id     text REFERENCES tenants(tenant_id),
  dealership_id text,
  reason        text NOT NULL CONSTRAINT work_controls_reason CHECK (length(reason) BETWEEN 1 AND 500),
  paused_by     text NOT NULL REFERENCES staff_users(user_id),
  paused_at     timestamptz NOT NULL DEFAULT now(),
  resumed_by    text REFERENCES staff_users(user_id),
  resumed_at    timestamptz,
  resume_reason text CONSTRAINT work_controls_resume_reason CHECK (resume_reason IS NULL OR length(resume_reason) BETWEEN 1 AND 500),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT work_controls_scope_ids CHECK (
    (scope = 'PLATFORM' AND tenant_id IS NULL AND dealership_id IS NULL)
    OR (scope = 'DEALERSHIP' AND tenant_id IS NOT NULL AND dealership_id IS NOT NULL)),
  CONSTRAINT work_controls_resumed CHECK ((resumed_at IS NULL) = (resumed_by IS NULL) AND (resumed_at IS NULL) = (resume_reason IS NULL))
);
CREATE UNIQUE INDEX work_controls_one_open_platform ON work_controls(scope) WHERE scope = 'PLATFORM' AND resumed_at IS NULL;
CREATE UNIQUE INDEX work_controls_one_open_dealership ON work_controls(dealership_id) WHERE scope = 'DEALERSHIP' AND resumed_at IS NULL;
CREATE INDEX work_controls_tenant ON work_controls(tenant_id, dealership_id);
`;
