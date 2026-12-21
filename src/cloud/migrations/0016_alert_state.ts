// Alert delivery (program task obs-2-alert-delivery, src/cloud/services/alerts.ts). The cloud tells operators about a
// critical health signal (obs-1) through a webhook, once when it opens, as a reminder while it stays open and once when
// it clears. These tables are the memory that keeps a restart from sending the same notice again.
//
// - alert_state: one row per critical signal that opened, keyed by tenant, dealership, signal code and subject (the box,
//   account or source it is about; '' when it is about the dealership as a whole). closed_at IS NULL means the alert
//   is still open, or cleared with its "resolved" notice not yet delivered. At most one such row exists per key, so a
//   tick can never open the same alert twice. A closed row stays as history; the signal opening again adds a new row.
//   last_notified_at is NULL until the first notice was delivered: then the next tick tries again. notices_sent counts
//   the delivered "opened" and reminder notices; the "resolved" one sets resolved_notified_at and closed_at instead.
// - alert_mutes: a staff member mutes alerts for one dealership while staff work on it. Every mute has an end time
//   (expires_at), so a forgotten mute cannot silence a dealership for good. Ending one early sets ended_at. The rows
//   are also the history; every change is audited as well.
// - With no row in either table nothing is sent and nothing is muted. The tables are only written when the cloud runs
//   with alerts switched on (META_LISTER_ALERT_WEBHOOK_FILE) or staff mute a dealership.
export const sql = /* sql */ `
CREATE TABLE alert_state (
  alert_id             text PRIMARY KEY,
  tenant_id            text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id        text NOT NULL,
  signal_code          text NOT NULL CONSTRAINT alert_state_code CHECK (length(signal_code) BETWEEN 1 AND 64),
  subject_id           text NOT NULL DEFAULT '' CONSTRAINT alert_state_subject CHECK (length(subject_id) <= 64),
  since                timestamptz,
  opened_at            timestamptz NOT NULL DEFAULT now(),
  last_notified_at     timestamptz,
  notices_sent         integer NOT NULL DEFAULT 0 CONSTRAINT alert_state_notices CHECK (notices_sent >= 0),
  resolved_at          timestamptz,
  resolved_notified_at timestamptz,
  closed_at            timestamptz,
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT alert_state_resolved_notice CHECK (resolved_notified_at IS NULL OR resolved_at IS NOT NULL)
);
CREATE UNIQUE INDEX alert_state_one_open ON alert_state(tenant_id, dealership_id, signal_code, subject_id) WHERE closed_at IS NULL;

CREATE TABLE alert_mutes (
  mute_id       text PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL,
  reason        text NOT NULL CONSTRAINT alert_mutes_reason CHECK (length(reason) BETWEEN 1 AND 500),
  muted_by      text NOT NULL REFERENCES staff_users(user_id),
  muted_at      timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  ended_by      text REFERENCES staff_users(user_id),
  ended_at      timestamptz,
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT alert_mutes_expiry CHECK (expires_at > muted_at),
  CONSTRAINT alert_mutes_ended CHECK ((ended_at IS NULL) = (ended_by IS NULL))
);
CREATE INDEX alert_mutes_dealership ON alert_mutes(tenant_id, dealership_id, expires_at);
`;
