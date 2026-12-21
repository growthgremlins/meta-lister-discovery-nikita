// Per-dealership assistant fields (task ai-7-dealership-fields, owner decision D52, src/cloud/assistant/dealership-fields.ts).
// One global assistant configuration serves every dealership; a dealership differs only by these few plain-text
// fields (name, city, address, phone, website, hours, sender role, and at most 20 custom keys). The prompt shows them
// as facts in a "Dealership details" block and fills {{key}} placeholders with them.
//
// - One row per (dealership, key). A cleared field is a deleted row; an unset dealership_name falls back to
//   dealerships.name when read.
// - The key and value limits are checked here as well as in the service: key ^[a-z][a-z0-9_]{0,39}$, value
//   1..300 characters. The service also refuses control characters, {{ }} and secret-like values.
// - tenant_id is carried and tied to the dealership by the composite foreign key, so a row cannot name a dealership
//   of another tenant.
export const sql = /* sql */ `
CREATE TABLE dealership_assistant_fields (
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL,
  key            text NOT NULL CONSTRAINT dealership_assistant_fields_key CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  value          text NOT NULL CONSTRAINT dealership_assistant_fields_value CHECK (length(value) BETWEEN 1 AND 300),
  updated_by     text NOT NULL REFERENCES staff_users(user_id),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dealership_id, key),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id)
);
CREATE INDEX dealership_assistant_fields_tenant ON dealership_assistant_fields (tenant_id, dealership_id);
`;
