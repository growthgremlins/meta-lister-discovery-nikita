// Remote sign-in links (program task sgn-2-remote-sign-in-link, src/cloud/services/sign-in-links.ts). A staff member
// gives one salesperson a one-time link that opens one account's live sign-in screen from outside the dealership's
// network, for one open sign-in session only.
//
// - sign_in_links: one row per link. Only hashes are kept: token_hash is the sha256 of the link's secret, binding_hash
//   the sha256 of the second secret given to the first browser that used the link, viewer_ticket_hash the sha256 of
//   the one unused 60-second WebSocket ticket. The secrets themselves are never stored.
// - A link is alive while revoked_at IS NULL, expires_at is in the future and its enrollment session is still open.
//   The session ending (finished, cancelled, expired or failed) kills the link without a write here.
// - At most one live link per session: making a new one revokes the older one first (the partial unique index).
// - authorized_by is the staff member's note of who said yes; it is also in the audit log.
// - With the setting META_LISTER_REMOTE_SIGN_IN_ORIGIN absent nothing writes to this table.
export const sql = /* sql */ `
CREATE TABLE sign_in_links (
  link_id                  text PRIMARY KEY,
  tenant_id                text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id            text NOT NULL,
  account_id               text NOT NULL REFERENCES accounts(account_id),
  enrollment_id            text NOT NULL REFERENCES enrollment_sessions(enrollment_id),
  token_hash               text NOT NULL CONSTRAINT sign_in_links_token_hash CHECK (length(token_hash) = 64),
  created_by               text NOT NULL REFERENCES staff_users(user_id),
  authorized_by            text NOT NULL CONSTRAINT sign_in_links_authorized_by CHECK (length(authorized_by) BETWEEN 1 AND 300),
  created_at               timestamptz NOT NULL DEFAULT now(),
  expires_at               timestamptz NOT NULL,
  redeemed_at              timestamptz,
  binding_hash             text CONSTRAINT sign_in_links_binding_hash CHECK (binding_hash IS NULL OR length(binding_hash) = 64),
  viewer_ticket_hash       text,
  viewer_ticket_expires_at timestamptz,
  revoked_at               timestamptz,
  revoked_by               text REFERENCES staff_users(user_id),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT sign_in_links_redeemed CHECK ((redeemed_at IS NULL) = (binding_hash IS NULL))
);
CREATE UNIQUE INDEX sign_in_links_token ON sign_in_links(token_hash);
CREATE UNIQUE INDEX sign_in_links_one_live_per_session ON sign_in_links(enrollment_id) WHERE revoked_at IS NULL;
CREATE INDEX sign_in_links_by_account ON sign_in_links(tenant_id, account_id);
`;
