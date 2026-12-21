// The Store tick of an account (#424, owner decision 2026-12-10, D96): before Start warm-up, staff confirm on the
// dashboard Setup page that the Store licence key is entered and "Choose photos before filling" is off in this
// salesperson's browser profile. One row per account, tenant, dealership, account and device scoped: the device is the
// box the tick was made for, so a move to another box (a new profile) needs a new tick. `ready` false is a cleared
// tick; the row keeps who changed it last and when (each change is also audited, store-ready.ts). The tick only gates
// a start (pilot-policy.ts warmUpBlockers, STORE_NOT_CONFIRMED): clearing it never stops a warm-up already running, and
// accounts without a row are simply not confirmed.
export const sql = /* sql */ `
CREATE TABLE store_ready_confirmations (
  account_id    text PRIMARY KEY REFERENCES accounts(account_id),
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  device_id     text NOT NULL REFERENCES devices(device_id),
  ready         boolean NOT NULL,
  changed_by    text NOT NULL,
  changed_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX store_ready_confirmations_dealership ON store_ready_confirmations (tenant_id, dealership_id);
`;
