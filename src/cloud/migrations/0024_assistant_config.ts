// The versioned production AI configuration (task ai-4-assistant-config-versions, owner decision D38). One row of
// assistant_config_versions is one immutable version of either the GLOBAL Dreidas sales configuration (no tenant and no
// dealership: it belongs to Dreidas, not to a dealer group) or one dealership's override (tenant and dealership ids
// set). scope_key is 'GLOBAL' or the dealership id, so one partial unique index keeps at most one ACTIVE version per
// scope. The content columns are written once at insert; only state, its times, previous_active_id and approved_by
// change afterwards. previous_active_id is the version that was ACTIVE right before this one was last activated: a
// rollback walks back along it. approved_by is the approver named at the version's latest activation. settings never
// holds a secret, only the name of a credential file (checked in src/cloud/assistant/config).
// Training approval (D38), bound in the database whatever the code path: a version imported from a training export
// leaves DRAFT (ACTIVE or RETIRED) only with an approver on its own row (assistant_config_versions_training_approval).
// assistant_config_events records every activation and rollback with who, the review note and the approver; an
// ACTIVATE event must name its version and that version's real source (a foreign key on both), and one of a
// training-imported version must name the approver.
export const sql = /* sql */ `
CREATE TABLE assistant_config_versions (
  version_id          text PRIMARY KEY,
  scope               text NOT NULL CHECK (scope IN ('GLOBAL', 'DEALERSHIP')),
  scope_key           text NOT NULL,
  tenant_id           text REFERENCES tenants(tenant_id),
  dealership_id       text REFERENCES dealerships(dealership_id),
  version_number      integer NOT NULL CHECK (version_number > 0),
  state               text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'ACTIVE', 'RETIRED')),
  source              text NOT NULL CHECK (source IN ('MANUAL', 'TRAINING_IMPORT')),
  source_ref          text,
  based_on_version_id text REFERENCES assistant_config_versions(version_id),
  instructions        text NOT NULL,
  settings            jsonb NOT NULL,
  example_sets        jsonb NOT NULL,
  replays             jsonb NOT NULL,
  content_sha256      text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  previous_active_id  text REFERENCES assistant_config_versions(version_id),
  approved_by         text,
  created_by          text NOT NULL REFERENCES staff_users(user_id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  activated_at        timestamptz,
  retired_at          timestamptz,
  CONSTRAINT assistant_config_versions_scope_ids CHECK (
    (scope = 'GLOBAL' AND scope_key = 'GLOBAL' AND tenant_id IS NULL AND dealership_id IS NULL)
    OR (scope = 'DEALERSHIP' AND tenant_id IS NOT NULL AND dealership_id IS NOT NULL AND scope_key = dealership_id)
  ),
  CONSTRAINT assistant_config_versions_training_ref CHECK (source <> 'TRAINING_IMPORT' OR source_ref IS NOT NULL),
  CONSTRAINT assistant_config_versions_training_approval CHECK (
    source <> 'TRAINING_IMPORT' OR state = 'DRAFT' OR length(btrim(coalesce(approved_by, ''))) > 0
  ),
  CONSTRAINT assistant_config_versions_number UNIQUE (scope_key, version_number),
  CONSTRAINT assistant_config_versions_id_source UNIQUE (version_id, source)
);
CREATE UNIQUE INDEX assistant_config_one_active ON assistant_config_versions (scope_key) WHERE state = 'ACTIVE';
CREATE INDEX assistant_config_versions_dealership ON assistant_config_versions (tenant_id, dealership_id);

CREATE TABLE assistant_config_events (
  event_id            text PRIMARY KEY,
  scope_key           text NOT NULL,
  tenant_id           text REFERENCES tenants(tenant_id),
  dealership_id       text REFERENCES dealerships(dealership_id),
  action              text NOT NULL CHECK (action IN ('ACTIVATE', 'ROLLBACK')),
  version_id          text REFERENCES assistant_config_versions(version_id),  -- ACTIVE afterwards; NULL when a rollback left no override
  replaced_version_id text REFERENCES assistant_config_versions(version_id),  -- ACTIVE before
  version_source      text CHECK (version_source IN ('MANUAL', 'TRAINING_IMPORT')),
  actor_id            text NOT NULL REFERENCES staff_users(user_id),
  approved_by         text,
  review_note         text NOT NULL CHECK (length(btrim(review_note)) > 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_config_events_activation_source CHECK (action <> 'ACTIVATE' OR (version_id IS NOT NULL AND version_source IS NOT NULL)),
  CONSTRAINT assistant_config_events_version_source FOREIGN KEY (version_id, version_source)
    REFERENCES assistant_config_versions (version_id, source),
  CONSTRAINT assistant_config_events_training_approval CHECK (
    action <> 'ACTIVATE' OR version_source IS DISTINCT FROM 'TRAINING_IMPORT' OR length(btrim(coalesce(approved_by, ''))) > 0
  )
);
CREATE INDEX assistant_config_events_scope ON assistant_config_events (scope_key, created_at);
`;
