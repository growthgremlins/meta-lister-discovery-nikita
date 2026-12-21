// A dealership can be hidden from the dashboard's lists (owner, 2026-12-03): test, duplicate and holding dealerships
// crowd the Overview. Hiding changes nothing else: its boxes, accounts and jobs keep working, and its pages still
// open by their address. NULL means shown.
export const sql = /* sql */ `
ALTER TABLE dealerships ADD COLUMN hidden_at timestamptz;
`;
