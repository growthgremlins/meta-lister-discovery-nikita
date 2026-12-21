// D49 Phase 1: saves and group joins (task pil-phase1-saves-groups-cloud). Additive:
//  - facebook_groups: the dealership's list of Facebook groups its accounts join during Phase 1, by
//    a Facebook group address (parseFacebookGroupUrl in src/shared/protocol.ts; group_key is the group's id or slug, url the
//    canonical address). Removing a
//    group keeps its row (active false); adding it again re-activates the same row. One row per group key per
//    dealership, compared without case.
//  - account_group_joins: per account and group, the last known join state (JOINED, REQUESTED, NEEDS_PERSON,
//    NOT_AVAILABLE) and the job that reported it. NEEDS_PERSON and NOT_AVAILABLE are never retried automatically.
//  - pilot_policies.allowed_kinds may also hold SAVE_LISTING and JOIN_GROUP (the check is replaced by a wider one).
// No seller name, no group member and no secret is stored here.
import { FACEBOOK_GROUPS_URL_PREFIX } from '../../shared/protocol.js';

export const sql = `
CREATE TABLE facebook_groups (
  group_id       text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  group_key      text NOT NULL CHECK (group_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'),
  url            text NOT NULL CHECK (url = '${FACEBOOK_GROUPS_URL_PREFIX}' || group_key),
  name           text CHECK (name IS NULL OR (length(name) BETWEEN 1 AND 120)),
  added_by       text NOT NULL,
  added_at       timestamptz NOT NULL DEFAULT now(),
  active         boolean NOT NULL DEFAULT true,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX facebook_groups_one_per_key ON facebook_groups (dealership_id, lower(group_key));
CREATE INDEX facebook_groups_tenant ON facebook_groups (tenant_id, dealership_id);

CREATE TABLE account_group_joins (
  account_id     text NOT NULL REFERENCES accounts(account_id),
  group_id       text NOT NULL REFERENCES facebook_groups(group_id),
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  state          text NOT NULL CHECK (state IN ('JOINED', 'REQUESTED', 'NEEDS_PERSON', 'NOT_AVAILABLE')),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  last_job_id    text REFERENCES jobs(job_id),
  PRIMARY KEY (account_id, group_id)
);

CREATE INDEX account_group_joins_group ON account_group_joins (group_id);

ALTER TABLE pilot_policies DROP CONSTRAINT pilot_policies_allowed_kinds_check;
ALTER TABLE pilot_policies ADD CONSTRAINT pilot_policies_allowed_kinds_check
  CHECK (allowed_kinds <@ ARRAY['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY', 'SAVE_LISTING', 'JOIN_GROUP']::text[]);
`;
