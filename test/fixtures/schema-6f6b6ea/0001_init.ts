// FIXTURE (task rel-2-upgrade-migration-compat): src/cloud/migrations/0001_init.ts exactly as it was at commit 6f6b6ea,
// the release cloudhost runs (image meta-lister-pilot:6f6b6ea). Copied with git show 6f6b6ea:src/cloud/migrations/0001_init.ts.
// Never edit the SQL below: it is the old schema an upgrade starts from. The test pins its sha256.

// Initial schema. Every business row carries tenant_id + dealership_id from day one (P05).
// Plain Postgres SQL: runs on real PostgreSQL and on PGlite (Postgres compiled to WASM) in tests.
export const sql = /* sql */ `
CREATE TABLE tenants (
  tenant_id   text PRIMARY KEY,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE dealerships (
  dealership_id text PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  name          text NOT NULL,
  timezone      text NOT NULL DEFAULT 'America/Chicago',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dealerships_tenant ON dealerships(tenant_id);

CREATE TABLE staff_users (
  user_id       text PRIMARY KEY,
  tenant_id     text REFERENCES tenants(tenant_id),  -- NULL only for Dreidas platform admins
  email         text NOT NULL UNIQUE,
  role          text NOT NULL CHECK (role IN ('platform_admin', 'tenant_admin', 'operator')),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'platform_admin') = (tenant_id IS NULL))
);

CREATE TABLE staff_tokens (
  token_hash  text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES staff_users(user_id),
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  device_id        text PRIMARY KEY,
  tenant_id        text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id    text NOT NULL REFERENCES dealerships(dealership_id),
  name             text NOT NULL,
  public_key_pem   text NOT NULL,
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  agent_version    text,
  protocol_version integer,
  last_seen_at     timestamptz,
  last_heartbeat   jsonb,
  paired_at        timestamptz NOT NULL DEFAULT now(),
  revoked_at       timestamptz
);
CREATE INDEX devices_dealership ON devices(dealership_id);

CREATE TABLE pairing_codes (
  code_hash         text PRIMARY KEY,
  tenant_id         text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id     text NOT NULL REFERENCES dealerships(dealership_id),
  device_name       text NOT NULL,
  created_by        text REFERENCES staff_users(user_id),
  expires_at        timestamptz NOT NULL,
  used_at           timestamptz,
  used_by_device_id text
);

CREATE TABLE device_challenges (
  nonce       text PRIMARY KEY,
  device_id   text NOT NULL REFERENCES devices(device_id),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

CREATE TABLE device_tokens (
  token_hash  text PRIMARY KEY,
  device_id   text NOT NULL REFERENCES devices(device_id),
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One salesperson's platform account, executed in one persistent browser profile on one device.
CREATE TABLE accounts (
  account_id        text PRIMARY KEY,
  tenant_id         text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id     text NOT NULL REFERENCES dealerships(dealership_id),
  device_id         text NOT NULL REFERENCES devices(device_id),
  display_name      text NOT NULL,
  platform          text NOT NULL CHECK (platform IN ('testmarket', 'facebook_marketplace')),
  platform_base_url text,
  external_handle   text,  -- the username the platform shows; proves the right account is signed in
  status            text NOT NULL DEFAULT 'PENDING_ENROLLMENT'
                    CHECK (status IN ('PENDING_ENROLLMENT', 'READY', 'NEEDS_ATTENTION', 'DISABLED')),
  status_reason     text,
  auto_reply        boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX accounts_device ON accounts(device_id);

CREATE TABLE vehicles (
  vehicle_id    text PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  vin           text NOT NULL,
  stock_number  text NOT NULL,
  year          integer NOT NULL,
  make          text NOT NULL,
  model         text NOT NULL,
  trim          text NOT NULL DEFAULT '',
  mileage       integer NOT NULL CHECK (mileage >= 0),
  price_cents   integer NOT NULL CHECK (price_cents >= 0),
  description   text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'IN_STOCK' CHECK (status IN ('IN_STOCK', 'SOLD')),
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dealership_id, vin, stock_number)
);

CREATE TABLE vehicle_photos (
  photo_id     text PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants(tenant_id),
  vehicle_id   text NOT NULL REFERENCES vehicles(vehicle_id),
  position     integer NOT NULL,
  sha256       text NOT NULL,
  content_type text NOT NULL,
  bytes        bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vehicle_id, position)
);

-- Our record of one external listing (blueprint M04: external listing identity).
CREATE TABLE listings (
  listing_id               text PRIMARY KEY,
  tenant_id                text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id            text NOT NULL REFERENCES dealerships(dealership_id),
  account_id               text NOT NULL REFERENCES accounts(account_id),
  vehicle_id               text NOT NULL REFERENCES vehicles(vehicle_id),
  status                   text NOT NULL CHECK (status IN ('PENDING_CREATE', 'LIVE', 'RETIRING', 'RETIRED', 'UNKNOWN')),
  external_listing_id      text,
  external_url             text,
  verified_vehicle_version integer,
  last_verified_at         timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX listings_one_open_per_account_vehicle ON listings(account_id, vehicle_id) WHERE status <> 'RETIRED';
CREATE UNIQUE INDEX listings_external_identity ON listings(account_id, external_listing_id) WHERE external_listing_id IS NOT NULL;

-- One intended real-world effect (blueprint E01). operation_key is its stable semantic name.
CREATE TABLE business_operations (
  operation_id  text PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  account_id    text NOT NULL REFERENCES accounts(account_id),
  kind          text NOT NULL,
  operation_key text NOT NULL,
  target_key    text NOT NULL,
  payload       jsonb NOT NULL,
  payload_hash  text NOT NULL,
  state         text NOT NULL CHECK (state IN ('PENDING', 'IN_DOUBT', 'DONE', 'FAILED', 'CANCELLED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, operation_key)
);

-- Transport ticket(s) for an operation. attempt_no is the fencing token.
CREATE TABLE jobs (
  job_id                 text PRIMARY KEY,
  tenant_id              text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id          text NOT NULL REFERENCES dealerships(dealership_id),
  device_id              text NOT NULL REFERENCES devices(device_id),
  account_id             text NOT NULL REFERENCES accounts(account_id),
  operation_id           text NOT NULL REFERENCES business_operations(operation_id),
  kind                   text NOT NULL,
  target_key             text NOT NULL,
  has_side_effect        boolean NOT NULL,
  schema_version         integer NOT NULL DEFAULT 1,
  payload                jsonb NOT NULL,
  payload_hash           text NOT NULL,
  state                  text NOT NULL CHECK (state IN ('QUEUED', 'CLAIMED', 'SENDING', 'VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED')),
  attempt_no             integer NOT NULL DEFAULT 0,
  not_sent_retries       integer NOT NULL DEFAULT 0,
  lease_expires_at       timestamptz,
  priority               integer NOT NULL DEFAULT 0,
  result                 jsonb,
  failure_reason         text,
  last_completed_attempt integer,
  last_completed_outcome text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  finished_at            timestamptz
);
-- A business operation never has two live tickets, and never gets a new one after success or while in doubt.
CREATE UNIQUE INDEX jobs_one_live_per_operation ON jobs(operation_id)
  WHERE state IN ('QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN', 'VERIFIED');
-- One executor per account: at most one job claimed or sending per account.
CREATE UNIQUE INDEX jobs_one_active_per_account ON jobs(account_id) WHERE state IN ('CLAIMED', 'SENDING');
CREATE INDEX jobs_claim_order ON jobs(device_id, state, priority, created_at);

CREATE TABLE job_events (
  job_id      text NOT NULL REFERENCES jobs(job_id),
  attempt_no  integer NOT NULL,
  seq         integer NOT NULL,
  event_type  text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, attempt_no, seq)
);

CREATE TABLE messages (
  message_id          text PRIMARY KEY,
  tenant_id           text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id       text NOT NULL REFERENCES dealerships(dealership_id),
  account_id          text NOT NULL REFERENCES accounts(account_id),
  external_thread_id  text NOT NULL,
  external_message_id text NOT NULL,
  direction           text NOT NULL CHECK (direction IN ('IN', 'OUT')),
  body                text NOT NULL,
  sent_at             text,
  observed_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_message_id)
);

-- A lead is a recorded buyer interaction with provenance (blueprint L01), never a guess.
CREATE TABLE leads (
  lead_id                   text PRIMARY KEY,
  tenant_id                 text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id             text NOT NULL REFERENCES dealerships(dealership_id),
  account_id                text NOT NULL REFERENCES accounts(account_id),
  external_thread_id        text NOT NULL,
  external_listing_id       text,
  listing_id                text REFERENCES listings(listing_id),
  vehicle_id                text REFERENCES vehicles(vehicle_id),
  buyer_handle              text NOT NULL,
  first_external_message_id text NOT NULL,
  first_message_body        text NOT NULL,
  status                    text NOT NULL CHECK (status IN ('NEW', 'REPLIED', 'NEEDS_REVIEW')),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_thread_id)
);

CREATE TABLE audit_events (
  audit_id   text PRIMARY KEY,
  tenant_id  text,
  actor_type text NOT NULL,
  actor_id   text,
  action     text NOT NULL,
  target     text,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  at         timestamptz NOT NULL DEFAULT now()
);
`;
