// The inventory sync engine's bookkeeping (program task inv-4-sync-engine). It only adds columns and widens one check.
//
// - inventory_sources.sync_rules: the per-source sync rules (gone thresholds, the mass-disappearance floor, photo hosts,
//   staleness), stored as the full merged object. '{}' means "the documented defaults" (src/cloud/inventory/sync/rules.ts).
// - inventory_observations.issues and outcome: what reconciling the observation found (issue objects such as
//   FIELD_MISSING_IN_SOURCE or PHOTOS_UNAVAILABLE) and what it did (CREATED, UNCHANGED, CANDIDATE, ...). An observation
//   is stamped in the same transaction that applied it, so outcome and reconciled_at are set together or not at all.
// - vehicle_changes.actor_type gains 'system': the sync engine writes its changes as the system principal
//   (actor_id 'inventory-sync'). 'sync' stays allowed so no row written under 0010 becomes invalid. The old check came
//   from the inline CHECK on actor_type in 0010, which PostgreSQL (and PGlite) names vehicle_changes_actor_type_check.
//   It is dropped by name without IF EXISTS, so a wrong name fails this migration loudly.
export const sql = /* sql */ `
ALTER TABLE inventory_sources
  ADD COLUMN sync_rules jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(sync_rules) = 'object');

ALTER TABLE inventory_observations
  ADD COLUMN issues jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues) = 'array');
ALTER TABLE inventory_observations
  ADD COLUMN outcome text CHECK (outcome IN (
    'CREATED', 'UPDATED', 'UNCHANGED', 'LINKED', 'RESTORED', 'CANDIDATE', 'CONFLICT', 'SOLD_NOT_IMPORTED', 'GONE'
  ));
ALTER TABLE inventory_observations
  ADD CONSTRAINT inventory_observations_outcome_stamped CHECK ((reconciled_at IS NULL) = (outcome IS NULL));

ALTER TABLE vehicle_changes DROP CONSTRAINT vehicle_changes_actor_type_check;
ALTER TABLE vehicle_changes
  ADD CONSTRAINT vehicle_changes_actor_type_check CHECK (actor_type IN ('staff', 'sync', 'system'));
`;
