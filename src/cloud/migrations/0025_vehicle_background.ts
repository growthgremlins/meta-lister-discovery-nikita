// The owner-approved background replacement for the store-ui operator, both or neither. bg_scene is the Store's scene
// id (short, lower case, never 'off'; the worker also checks it against the Store's own list and its pin). bg_photo_indexes
// is a JSON array of the Store picker's 1-based tile numbers to edit: whole numbers 1..10, strictly ascending (so
// unique), 1..8 of them. The CHECK reads jsonb's canonical text form ("[1, 3, 10]"), so a fraction, a string, a nested
// array, a duplicate or an out-of-order list is refused without a helper function. Both columns are NULL for every
// existing vehicle, and the listing package leaves the keys out while they are NULL, so existing packages and their
// payload hashes do not change. The inventory sync never writes these columns.
export const sql = `
ALTER TABLE vehicles ADD COLUMN bg_scene text NULL
  CONSTRAINT vehicles_bg_scene_check CHECK (bg_scene IS NULL OR (bg_scene ~ '^[a-z][a-z0-9_-]{0,31}$' AND bg_scene <> 'off'));
ALTER TABLE vehicles ADD COLUMN bg_photo_indexes jsonb NULL
  CONSTRAINT vehicles_bg_photo_indexes_check CHECK (
    bg_photo_indexes IS NULL OR CASE WHEN jsonb_typeof(bg_photo_indexes) = 'array' THEN
      jsonb_array_length(bg_photo_indexes) BETWEEN 1 AND 8
      AND (left(bg_photo_indexes::text, -1) || ', ') ~ '^\\[(1, )?(2, )?(3, )?(4, )?(5, )?(6, )?(7, )?(8, )?(9, )?(10, )?$'
    ELSE false END);
ALTER TABLE vehicles ADD CONSTRAINT vehicles_bg_both_or_neither_check CHECK ((bg_scene IS NULL) = (bg_photo_indexes IS NULL));
`;
