// The Facebook posting switch per account (task pil-db-facebook-posting-switch, owner decision D47). It replaces the
// cloud settings META_LISTER_PILOT_FACEBOOK_ACCOUNT(S): an account gets Facebook work only while its row here is
// enabled. A Dreidas admin (platform_admin) switches it in the dashboard or the admin API (services/facebook-posting.ts);
// every change is audited (FACEBOOK_POSTING_ENABLED / FACEBOOK_POSTING_DISABLED). No row means off. No cap on the number
// of enabled accounts. Only facebook_marketplace accounts get a row; the service refuses any other platform.
export const sql = `
CREATE TABLE facebook_posting (
  account_id    text PRIMARY KEY REFERENCES accounts(account_id),
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  enabled       boolean NOT NULL,
  changed_at    timestamptz NOT NULL DEFAULT now(),
  changed_by    text NOT NULL REFERENCES staff_users(user_id)
);
CREATE INDEX facebook_posting_enabled ON facebook_posting (tenant_id, account_id) WHERE enabled;
`;
