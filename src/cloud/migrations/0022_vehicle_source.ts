// Two optional vehicle facts for the store-ui operator task. source_url is the dealer's own vehicle detail page (the
// worker's browser opens it); store_description_sha256 is the sha256 (64 lowercase hex) of the description text the
// owner approved. Both are NULL for every existing vehicle, and the listing package leaves its keys out while a column
// is NULL, so existing packages and their payload hashes do not change. The inventory sync never writes these columns.
export const sql = `
ALTER TABLE vehicles ADD COLUMN source_url text NULL
  CONSTRAINT vehicles_source_url_check CHECK (source_url IS NULL OR (source_url LIKE 'https://%' AND length(source_url) <= 2048));
ALTER TABLE vehicles ADD COLUMN store_description_sha256 text NULL
  CONSTRAINT vehicles_store_description_sha256_check CHECK (store_description_sha256 IS NULL OR store_description_sha256 ~ '^[0-9a-f]{64}$');
`;
