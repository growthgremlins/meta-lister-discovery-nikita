// New vehicles without a mileage (inventory sprint). A dealership website often lists no odometer reading for a new
// vehicle. Such a record used to be kept as a MISSING_MILEAGE candidate and never became inventory. Nothing is made up
// for it: the vehicle is stored with mileage NULL.
//
// - vehicles.mileage may be NULL ("the source lists none"). The mileage >= 0 check of 0001_init stays: it passes NULL.
// - vehicles.condition: the condition the inventory source showed (NEW, USED, CERTIFIED), written by the inventory
//   sync only when the source states it. NULL for vehicles staff entered and for rows from before this migration,
//   until a sync run reads their page again.
// Additive: every existing row keeps its mileage, and older cloud code that always writes a mileage keeps working.
export const sql = /* sql */ `
ALTER TABLE vehicles ALTER COLUMN mileage DROP NOT NULL;

ALTER TABLE vehicles
  ADD COLUMN condition text NULL
    CONSTRAINT vehicles_condition_check CHECK (condition IN ('NEW', 'USED', 'CERTIFIED'));
`;
