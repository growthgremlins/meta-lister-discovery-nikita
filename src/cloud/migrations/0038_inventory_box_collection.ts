// Inventory collection through the dealership box (owner mandate 2026-12-01; docs/ops/INVENTORY_BOX_COLLECTION.md).
// Additive only: every existing source stays collector 'CLOUD' and older cloud code ignores the new columns and tables.
//
// - inventory_sources.collector: who makes the requests to the dealership website. 'CLOUD' is the cloud's own fetcher;
//   'BOX' sends every request through the inventory agent of collector_device_id, a device of the same dealership
//   (checked by the source service). A BOX source whose device is gone waits for a box; it never falls back to the cloud.
// - devices.inventory_agent_*: the box's inventory agent has its own Ed25519 key (registered by the worker on every
//   start), separate from the device key, and reports its health with each poll.
// - device_agent_tokens: tokens issued to an agent after it signs a challenge. Only the sha256 is stored. They are
//   accepted on the inventory agent routes only; the device token paths never read this table.
// - dealership_origins: the website origins (https://host) a dealership's box may open for that dealership's vehicle
//   pages. Replaces the origin that was built into the worker. Edited by tenant admins.
// - vehicles.source_url_set_by: 'STAFF' when a person set the vehicle page address, 'SYNC' when inventory sync wrote
//   it from the page it read. Sync never overwrites a STAFF value. NULL for rows from before this migration.
export const sql = /* sql */ `
ALTER TABLE inventory_sources
  ADD COLUMN collector text NOT NULL DEFAULT 'CLOUD'
    CONSTRAINT inventory_sources_collector_check CHECK (collector IN ('CLOUD', 'BOX')),
  ADD COLUMN collector_device_id text NULL REFERENCES devices(device_id);

ALTER TABLE devices
  ADD COLUMN inventory_agent_public_key_pem text NULL,
  ADD COLUMN inventory_agent_status jsonb NULL,
  ADD COLUMN inventory_agent_seen_at timestamptz NULL;

CREATE TABLE device_agent_tokens (
  token_hash  text PRIMARY KEY CONSTRAINT device_agent_tokens_hash CHECK (length(token_hash) = 64),
  device_id   text NOT NULL REFERENCES devices(device_id),
  tenant_id   text NOT NULL REFERENCES tenants(tenant_id),
  purpose     text NOT NULL CONSTRAINT device_agent_tokens_purpose CHECK (purpose IN ('inventory')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX device_agent_tokens_device ON device_agent_tokens(device_id);

CREATE TABLE dealership_origins (
  dealership_id     text NOT NULL,
  tenant_id         text NOT NULL REFERENCES tenants(tenant_id),
  origin            text NOT NULL CONSTRAINT dealership_origins_origin CHECK (origin LIKE 'https://%' AND length(origin) <= 300 AND origin NOT LIKE '%/' AND position('/' in substring(origin from 9)) = 0),
  note              text NULL CONSTRAINT dealership_origins_note CHECK (note IS NULL OR length(note) <= 300),
  added_by_user_id  text NULL REFERENCES staff_users(user_id),
  added_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dealership_id, origin),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id)
);

ALTER TABLE vehicles
  ADD COLUMN source_url_set_by text NULL
    CONSTRAINT vehicles_source_url_set_by_check CHECK (source_url_set_by IS NULL OR source_url_set_by IN ('STAFF', 'SYNC'));
`;
