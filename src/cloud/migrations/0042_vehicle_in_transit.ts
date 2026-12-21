// Vehicles in transit (inventory sprint, inv-in-transit-status). A dealership website lists vehicles that are ordered
// but not on the lot yet (Dealer.com: "status":"in_transit_at_factory"), usually without a stock number or a mileage.
// They used to be held as incomplete records; now the inventory sync keeps them as vehicles that are never listed.
//
// - vehicles.status gains IN_TRANSIT: known to the dealership, not for sale yet. The listing planner and the job
//   gate only ever plan or publish IN_STOCK vehicles; a listing that is already live is left alone, not retired.
// - vehicles.stock_number may be NULL ("the source gives none yet"), for an in-transit vehicle only: the sync fills it
//   when the vehicle arrives and turns IN_STOCK only with a stock number. Staff-entered vehicles still need one
//   (VehicleInputSchema). The UNIQUE (dealership_id, vin, stock_number) of 0001_init stays.
// Additive: every existing row keeps its status and stock number, and older cloud code that only writes IN_STOCK or
// SOLD with a stock number keeps working.
export const sql = /* sql */ `
ALTER TABLE vehicles DROP CONSTRAINT vehicles_status_check;
ALTER TABLE vehicles
  ADD CONSTRAINT vehicles_status_check CHECK (status IN ('IN_STOCK', 'SOLD', 'IN_TRANSIT'));

ALTER TABLE vehicles ALTER COLUMN stock_number DROP NOT NULL;
`;
