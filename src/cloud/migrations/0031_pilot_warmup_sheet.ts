// The warm-up from the owner's Best Practices sheet (task pil-warmup-sheet-policy, owner decision D48). Additive only:
// a policy row without the new values behaves exactly as before.
//  - active_windows: 2 to 4 posting windows in dealership-local minutes, [{"from": 420, "to": 600}, ...], sorted and
//    non-overlapping (checked in services/pilot-policy.ts). Empty (the default) means the single window of
//    active_from_minute/active_to_minute, as before. While windows are stored, the two columns hold their covering span.
//  - creates_per_hour: at most this many CREATE_LISTING admissions in any 60 minutes per account. NULL: no cap.
//  - create_gap_minutes: the minimum minutes between two admitted creates, per ramp day ([1440, 120, ...]); the last
//    entry holds for later days. Empty (the default): no gap.
export const sql = `
ALTER TABLE pilot_policies
  ADD COLUMN active_windows jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(active_windows) = 'array'),
  ADD COLUMN creates_per_hour integer CHECK (creates_per_hour IS NULL OR creates_per_hour >= 0),
  ADD COLUMN create_gap_minutes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(create_gap_minutes) = 'array');
`;
