// The salesperson's Sold page access (task sold-2-rep-sold-page, owner decisions D56/D57, docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md).
//
// rep_sold_links holds each salesperson's personal Sold page link: only the SHA-256 of its random secret is stored, the
// secret itself is shown to staff once. At most one live link per account (the partial unique index): making a new one
// ends the old one (revoke_reason REPLACED) and keeps the devices that already opened it; Turn off (STAFF) ends the
// link and every device.
//
// rep_sold_devices holds the devices that opened a link: the SHA-256 of the long random secret in the device's Sold
// cookie, the account it belongs to and when it was last used. A device row grants only that salesperson's Sold page.
export const sql = /* sql */ `
CREATE TABLE rep_sold_links (
  link_id        text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  account_id     text NOT NULL REFERENCES accounts(account_id),
  token_hash     text NOT NULL UNIQUE,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  revoked_by     text,
  revoke_reason  text CONSTRAINT rep_sold_links_revoke_reason CHECK (revoke_reason IN ('STAFF', 'REPLACED')),
  CONSTRAINT rep_sold_links_revoked CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE UNIQUE INDEX rep_sold_links_one_live ON rep_sold_links (account_id) WHERE revoked_at IS NULL;

CREATE TABLE rep_sold_devices (
  device_id      text PRIMARY KEY,
  link_id        text NOT NULL REFERENCES rep_sold_links(link_id),
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  account_id     text NOT NULL REFERENCES accounts(account_id),
  secret_hash    text NOT NULL UNIQUE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  revoked_by     text
);
CREATE INDEX rep_sold_devices_account ON rep_sold_devices (account_id) WHERE revoked_at IS NULL;
`;
