// Standing remote sign-in invites (program task sgn-4-standing-sign-in-invite, src/cloud/services/sign-in-invites.ts).
// A tenant admin gives one salesperson an invite for ONE account that lasts days, not minutes. Opening it shows a
// Start button; Start opens a fresh sign-in session through the same path staff use, and the live screen then comes
// through an ordinary sign_in_links row made for that session (so the existing viewer ticket path is reused unchanged).
//
// - sign_in_invites: one row per invite. Only hashes are kept: token_hash is the sha256 of the invite's secret,
//   binding_hash the sha256 of the second secret given to the first browser that opened it. The secrets are never stored.
// - An invite is alive while revoked_at IS NULL, consumed_at IS NULL and expires_at is in the future, and its account
//   can still start a sign-in. A newer invite for the same account revokes the older one (the partial unique index).
// - consumed_at is set, in the same transaction, when a session the invite started ends COMPLETED (account READY).
// - enrollment_id and link_id name the last session the invite started and the link made for it.
// - sign_in_invite_starts: one row per Start (at most 6 per invite in any 24 hours). A row with a NULL enrollment_id
//   is a start being made; it is deleted again when the start is refused.
// - With the setting META_LISTER_REMOTE_SIGN_IN_ORIGIN absent nothing writes to these tables.
export const sql = /* sql */ `
CREATE TABLE sign_in_invites (
  invite_id      text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL,
  account_id     text NOT NULL REFERENCES accounts(account_id),
  token_hash     text NOT NULL CONSTRAINT sign_in_invites_token_hash CHECK (length(token_hash) = 64),
  created_by     text NOT NULL REFERENCES staff_users(user_id),
  authorized_by  text NOT NULL CONSTRAINT sign_in_invites_authorized_by CHECK (length(authorized_by) BETWEEN 1 AND 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  redeemed_at    timestamptz,
  binding_hash   text CONSTRAINT sign_in_invites_binding_hash CHECK (binding_hash IS NULL OR length(binding_hash) = 64),
  enrollment_id  text REFERENCES enrollment_sessions(enrollment_id),
  link_id        text REFERENCES sign_in_links(link_id),
  consumed_at    timestamptz,
  revoked_at     timestamptz,
  revoked_by     text REFERENCES staff_users(user_id),
  revoke_reason  text CONSTRAINT sign_in_invites_revoke_reason CHECK (revoke_reason IS NULL OR revoke_reason IN ('STAFF', 'REPLACED', 'ACCOUNT_STATE')),
  FOREIGN KEY (dealership_id, tenant_id) REFERENCES dealerships(dealership_id, tenant_id),
  CONSTRAINT sign_in_invites_redeemed CHECK ((redeemed_at IS NULL) = (binding_hash IS NULL)),
  CONSTRAINT sign_in_invites_revoked CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE UNIQUE INDEX sign_in_invites_token ON sign_in_invites(token_hash);
CREATE UNIQUE INDEX sign_in_invites_one_live_per_account ON sign_in_invites(account_id) WHERE revoked_at IS NULL AND consumed_at IS NULL;
CREATE INDEX sign_in_invites_by_enrollment ON sign_in_invites(enrollment_id);
CREATE INDEX sign_in_invites_by_tenant ON sign_in_invites(tenant_id, account_id);

CREATE TABLE sign_in_invite_starts (
  start_id       text PRIMARY KEY,
  invite_id      text NOT NULL REFERENCES sign_in_invites(invite_id),
  started_at     timestamptz NOT NULL DEFAULT now(),
  enrollment_id  text REFERENCES enrollment_sessions(enrollment_id)
);
CREATE INDEX sign_in_invite_starts_by_invite ON sign_in_invite_starts(invite_id, started_at);
`;
