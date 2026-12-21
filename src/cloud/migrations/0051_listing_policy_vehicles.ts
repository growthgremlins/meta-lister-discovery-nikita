// Which cars a dealership posts, and in which order (#374, owner decision D92, 2026-12-09: "Post used cars only,
// cheapest first").
//
// - listing_policies.vehicle_condition: ANY (every car, as before) or USED (only cars whose source says USED or
//   CERTIFIED; a new car, or one whose condition is not known, is held as NOT_A_USED_CAR). New creates only: a listing
//   that is up keeps its updates and its take-down.
// - listing_policies.vehicle_order: NEWEST_YEAR (the newest model year first, as before, #382) or LOWEST_PRICE.
// - listing_policies.default_background: the background a new listing's cover photo gets when the car has no background
//   setting of its own (vehicles.bg_scene): NONE (as before) or curb, the Store's Street scene. The box refuses a package
//   without a background while the Store's own setting has one, which stopped every car imported after the last bulk set.
// - listing_policies.leave_out_shared_photos: a picture that several cars of the dealership share (its ad, the same file
//   on every used car) is left out of a new listing.
//
// The defaults keep every existing dealership, and every policy row created later, exactly as it was.
export const sql = /* sql */ `
ALTER TABLE listing_policies
  ADD COLUMN vehicle_condition text NOT NULL DEFAULT 'ANY' CONSTRAINT listing_policies_vehicle_condition CHECK (vehicle_condition IN ('ANY', 'USED')),
  ADD COLUMN vehicle_order text NOT NULL DEFAULT 'NEWEST_YEAR' CONSTRAINT listing_policies_vehicle_order CHECK (vehicle_order IN ('NEWEST_YEAR', 'LOWEST_PRICE')),
  ADD COLUMN default_background text NOT NULL DEFAULT 'NONE' CONSTRAINT listing_policies_default_background CHECK (default_background IN ('NONE', 'curb')),
  ADD COLUMN leave_out_shared_photos boolean NOT NULL DEFAULT false;
`;
