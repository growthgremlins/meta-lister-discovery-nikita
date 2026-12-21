// Photos left out of a listing because they show the same shot as another (owner decision D67, 2026-12-04: the cover
// photo and the second photo are most of the time the same shot, "so we shouldnt be duplicating").
//
// omit_photo_indexes: the 1-based photo positions to leave out, or NULL for none (JSON array, checked by the service).
// photo_check_key: the sha256 values of the two photos that were compared ("<first>:<second>"), so a vehicle is
// compared again only when one of them changes. NULL: not compared yet.
export const sql = /* sql */ `
ALTER TABLE vehicles ADD COLUMN omit_photo_indexes jsonb NULL;
ALTER TABLE vehicles ADD COLUMN photo_check_key text NULL;
`;
