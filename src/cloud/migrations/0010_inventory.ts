// Inventory sources and their bookkeeping (program task inv-3-schema; decision D24: the dealership's own website first,
// feeds such as vAuto later). This migration only adds tables and columns. Fetching and syncing come in later tasks.
//
// - inventory_sources: one authorized place a dealership's inventory is read from, and who recorded that authorization.
// - inventory_sync_runs: one pass over a source. At most one RUNNING run per source (partial unique index).
// - inventory_observations: what one run saw for one source key, with the normalized record (per-field provenance)
//   and the raw evidence it came from.
// - inventory_vehicle_state: links a vehicle to its source key and tracks presence (PRESENT, MISSING or GONE).
//   The vehicles table and its IN_STOCK|SOLD vocabulary are unchanged.
// - inventory_candidates: records that cannot become a vehicle yet, with issue codes for a person to resolve.
// - vehicle_changes: field-level history of a vehicle, {field: [old, new]}, by sync or by staff.
//
// Every reference from one tenant-scoped row to another is a composite foreign key, so the database itself keeps a
// row in the tenant and dealership of what it points at: (source_id, tenant_id, dealership_id) to its source,
// (vehicle_id, tenant_id, dealership_id) to a vehicle, and (run_id, source_id) or (observation_id, source_id) to a
// run or an observation of the same source. Foreign keys are MATCH SIMPLE (a NULL column skips the check), so
// vehicle_changes also requires a source whenever it names a run. Two scope keys are added for that: dealerships
// (dealership_id, tenant_id) and vehicles (vehicle_id, tenant_id, dealership_id). Both columns already exist, and
// both are unique because their first column is the primary key, so existing rows cannot violate them. References to
// staff_users stay single-column: a platform admin may act for any tenant.
//
// vehicle_photos gains source_url and retired_at. Photos named by past or in-flight jobs are never changed or
// deleted: a replacement inserts a new row and retires the old one. "One photo per position" therefore only holds
// for current photos. The old table constraint came from an unnamed UNIQUE (vehicle_id, position) in 0001, which
// PostgreSQL (and PGlite) names vehicle_photos_vehicle_id_position_key. It is dropped by name without IF EXISTS, so a
// wrong name fails this migration loudly.
export const sql = /* sql */ `
ALTER TABLE dealerships ADD CONSTRAINT dealerships_scope_key UNIQUE (dealership_id, tenant_id);
ALTER TABLE vehicles ADD CONSTRAINT vehicles_scope_key UNIQUE (vehicle_id, tenant_id, dealership_id);

CREATE TABLE inventory_sources (
  source_id                text PRIMARY KEY,
  tenant_id                text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id            text NOT NULL,
  -- Extensible: a new adapter kind is one more value here plus its adapter. Feed kinds are accepted by the schema
  -- already, but the service refuses them until a feed adapter exists.
  kind                     text NOT NULL CONSTRAINT inventory_sources_kind_check
                             CHECK (kind IN ('website_structured', 'website_html', 'website_json', 'feed_vauto', 'feed_csv')),
  name                     text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  base_url                 text NOT NULL CHECK (base_url ~ '^https?://'),
  config                   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),  -- validated per kind by the service
  status                   text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'DISABLED')),
  -- Who at the dealership allowed us to read this source, how and when. Required: no source without a recorded authorization.
  authorization_note       text NOT NULL CHECK (length(btrim(authorization_note)) > 0),
  authorized_by_user_id    text NOT NULL REFERENCES staff_users(user_id),  -- the staff member who recorded the authorization
  refresh_interval_minutes integer NOT NULL DEFAULT 360 CHECK (refresh_interval_minutes BETWEEN 60 AND 10080),
  last_success_at          timestamptz,
  last_error_code          text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  UNIQUE (dealership_id, base_url),
  UNIQUE (source_id, tenant_id, dealership_id)  -- target of the children's composite foreign keys
);
CREATE INDEX inventory_sources_tenant ON inventory_sources(tenant_id, created_at);

CREATE TABLE inventory_sync_runs (
  run_id               text PRIMARY KEY,
  tenant_id            text NOT NULL,
  dealership_id        text NOT NULL,
  source_id            text NOT NULL,
  trigger              text NOT NULL CHECK (trigger IN ('SCHEDULED', 'MANUAL', 'RECOVERY')),
  state                text NOT NULL CHECK (state IN ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'ABANDONED')),
  -- The traversal fact alone: the run read every listing page without a page error. It is independent of state, so
  -- a PARTIAL run (record-level problems) or a FAILED one (reconciliation failed) can be complete. Sync marks
  -- vehicles missing only from a complete run that it reconciled, that is one that finished SUCCEEDED or PARTIAL.
  complete             boolean NOT NULL DEFAULT false,
  counts               jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  error_code           text,
  error_detail         text,
  requested_by_user_id text REFERENCES staff_users(user_id),  -- set for MANUAL runs
  started_at           timestamptz NOT NULL DEFAULT now(),
  heartbeat_at         timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz,
  FOREIGN KEY (source_id, tenant_id, dealership_id) REFERENCES inventory_sources(source_id, tenant_id, dealership_id),
  CHECK ((state = 'RUNNING') = (finished_at IS NULL)),
  UNIQUE (run_id, source_id)
);
CREATE UNIQUE INDEX inventory_sync_runs_one_running ON inventory_sync_runs(source_id) WHERE state = 'RUNNING';
CREATE INDEX inventory_sync_runs_source ON inventory_sync_runs(source_id, started_at);
CREATE INDEX inventory_sync_runs_tenant ON inventory_sync_runs(tenant_id, started_at);

CREATE TABLE inventory_observations (
  observation_id text PRIMARY KEY,
  tenant_id      text NOT NULL,
  dealership_id  text NOT NULL,
  source_id      text NOT NULL,
  run_id         text NOT NULL,
  source_key     text NOT NULL,  -- the source's own stable identity for the record (VIN, stock number or detail URL)
  vin            text,
  stock_number   text,
  normalized     jsonb NOT NULL CHECK (jsonb_typeof(normalized) = 'object'),  -- NormalizedVehicle, each field with its provenance
  raw_evidence   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(raw_evidence) = 'object'),
  content_hash   text NOT NULL,
  observed_at    timestamptz NOT NULL,
  reconciled_at  timestamptz,
  FOREIGN KEY (source_id, tenant_id, dealership_id) REFERENCES inventory_sources(source_id, tenant_id, dealership_id),
  FOREIGN KEY (run_id, source_id) REFERENCES inventory_sync_runs(run_id, source_id),
  UNIQUE (run_id, source_key),
  UNIQUE (observation_id, source_id)  -- target of inventory_candidates (last_observation_id, source_id)
);
CREATE INDEX inventory_observations_key ON inventory_observations(source_id, source_key, observed_at);
CREATE INDEX inventory_observations_vin ON inventory_observations(dealership_id, vin) WHERE vin IS NOT NULL;
CREATE INDEX inventory_observations_tenant ON inventory_observations(tenant_id, observed_at);

CREATE TABLE inventory_vehicle_state (
  vehicle_id               text PRIMARY KEY,
  tenant_id                text NOT NULL,
  dealership_id            text NOT NULL,
  source_id                text NOT NULL,
  source_key               text NOT NULL,
  state                    text NOT NULL CHECK (state IN ('PRESENT', 'MISSING', 'GONE')),
  last_seen_run_id         text NOT NULL,
  last_seen_at             timestamptz NOT NULL,
  missing_since            timestamptz,
  consecutive_missing_runs integer NOT NULL DEFAULT 0 CHECK (consecutive_missing_runs >= 0),
  facts_hash               text NOT NULL,
  photos_hash              text NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (vehicle_id, tenant_id, dealership_id) REFERENCES vehicles(vehicle_id, tenant_id, dealership_id),
  FOREIGN KEY (source_id, tenant_id, dealership_id) REFERENCES inventory_sources(source_id, tenant_id, dealership_id),
  FOREIGN KEY (last_seen_run_id, source_id) REFERENCES inventory_sync_runs(run_id, source_id),
  CHECK (
    (state = 'PRESENT' AND missing_since IS NULL AND consecutive_missing_runs = 0)
    OR (state IN ('MISSING', 'GONE') AND missing_since IS NOT NULL)
  ),
  UNIQUE (source_id, source_key)
);
CREATE INDEX inventory_vehicle_state_source ON inventory_vehicle_state(source_id, state);
CREATE INDEX inventory_vehicle_state_tenant ON inventory_vehicle_state(tenant_id, state);

CREATE TABLE inventory_candidates (
  candidate_id        text PRIMARY KEY,
  tenant_id           text NOT NULL,
  dealership_id       text NOT NULL,
  source_id           text NOT NULL,
  source_key          text NOT NULL,
  last_run_id         text NOT NULL,
  last_observation_id text,
  vin                 text,
  stock_number        text,
  -- Issue codes such as MISSING_VIN, INVALID_VIN, MISSING_PRICE, MISSING_MILEAGE, IDENTITY_CONFLICT, DUPLICATE_IN_SOURCE.
  issues              jsonb NOT NULL,
  normalized          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(normalized) = 'object'),
  state               text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'RESOLVED', 'IGNORED')),
  vehicle_id          text,  -- set when resolving links it to a vehicle
  resolution_note     text,
  resolved_by_user_id text REFERENCES staff_users(user_id),
  resolved_at         timestamptz,
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_id, tenant_id, dealership_id) REFERENCES inventory_sources(source_id, tenant_id, dealership_id),
  FOREIGN KEY (last_run_id, source_id) REFERENCES inventory_sync_runs(run_id, source_id),
  FOREIGN KEY (last_observation_id, source_id) REFERENCES inventory_observations(observation_id, source_id),
  FOREIGN KEY (vehicle_id, tenant_id, dealership_id) REFERENCES vehicles(vehicle_id, tenant_id, dealership_id),
  -- issues is an array, and an OPEN candidate names at least one problem.
  CHECK (CASE WHEN jsonb_typeof(issues) = 'array' THEN state <> 'OPEN' OR jsonb_array_length(issues) > 0 ELSE false END),
  UNIQUE (source_id, source_key)
);
CREATE INDEX inventory_candidates_tenant ON inventory_candidates(tenant_id, state);
CREATE INDEX inventory_candidates_source ON inventory_candidates(source_id, state);

CREATE TABLE vehicle_changes (
  change_id     text PRIMARY KEY,
  tenant_id     text NOT NULL,
  dealership_id text NOT NULL,
  vehicle_id    text NOT NULL,
  source_id     text,                                         -- NULL for a staff edit
  run_id        text,                                         -- NULL for a staff edit
  from_version  integer,                                      -- NULL when the vehicle was created
  to_version    integer NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('CREATED', 'UPDATED', 'MARKED_MISSING', 'MARKED_GONE', 'RESTORED', 'LINKED')),
  changes       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(changes) = 'object'),  -- {field: [old, new]}
  reason        text,
  actor_type    text NOT NULL CHECK (actor_type IN ('staff', 'sync')),
  actor_id      text,
  at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (vehicle_id, tenant_id, dealership_id) REFERENCES vehicles(vehicle_id, tenant_id, dealership_id),
  FOREIGN KEY (source_id, tenant_id, dealership_id) REFERENCES inventory_sources(source_id, tenant_id, dealership_id),
  FOREIGN KEY (run_id, source_id) REFERENCES inventory_sync_runs(run_id, source_id),
  CHECK (run_id IS NULL OR source_id IS NOT NULL),  -- a run is checked against its source, so it never comes without one
  CHECK (from_version IS NULL OR to_version >= from_version)
);
CREATE INDEX vehicle_changes_vehicle ON vehicle_changes(vehicle_id, at);
CREATE INDEX vehicle_changes_run ON vehicle_changes(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX vehicle_changes_tenant ON vehicle_changes(tenant_id, at);

ALTER TABLE vehicle_photos ADD COLUMN source_url text;
ALTER TABLE vehicle_photos ADD COLUMN retired_at timestamptz;
ALTER TABLE vehicle_photos DROP CONSTRAINT vehicle_photos_vehicle_id_position_key;
CREATE UNIQUE INDEX vehicle_photos_current_position ON vehicle_photos(vehicle_id, position) WHERE retired_at IS NULL;
`;
