// The description an unattended create typed (task fix-unattended-store-description-sha, owner decision D47).
//
// Once Start warm-up is pressed, posts go out without a per-post approval (D47), so nobody approves each car's Store
// text and there is no approved hash to compare it with. The box guards the text (not empty, within the length limit,
// names the vehicle), types it, checks the typed form against it, and reports the SHA-256 of what it typed; the cloud
// keeps it here, on the listing it created. NULL for a listing created before this, or by a worker that does not
// report it. Only 64 lower-case hex characters are accepted: never the text itself.
export const sql = /* sql */ `
ALTER TABLE listings ADD COLUMN description_sha256 text NULL
  CONSTRAINT listings_description_sha256_check CHECK (description_sha256 IS NULL OR description_sha256 ~ '^[0-9a-f]{64}$');
`;
