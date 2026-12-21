// Pairing codes get a stored, non-secret id (program task ops-1e-pairing-code-id). Staff list and revoke a pending
// code by this id; before it, the reference was derived from the code hash and a revoke scanned every pending code.
// The brief named this migration 0012, but 0012_listing_plans already holds that id. An applied id is never
// renumbered, so this takes 0013.
//
// - id: 'pc_' and 32 hex characters from gen_random_uuid() (built into PostgreSQL 13+ and PGlite). It is random, so
//   it says nothing about the code or its hash. The DEFAULT names every new code, whoever inserts it.
// - Backfill: the UPDATE gives every code that existed before this migration its own id (the function runs per row).
// - pairing_codes_id_key: unique, so revoke finds exactly one row through the index.
export const sql = /* sql */ `
ALTER TABLE pairing_codes ADD COLUMN id text;
UPDATE pairing_codes SET id = 'pc_' || replace(gen_random_uuid()::text, '-', '');
ALTER TABLE pairing_codes ALTER COLUMN id SET DEFAULT ('pc_' || replace(gen_random_uuid()::text, '-', ''));
ALTER TABLE pairing_codes ALTER COLUMN id SET NOT NULL;
ALTER TABLE pairing_codes ADD CONSTRAINT pairing_codes_id_key UNIQUE (id);
`;
