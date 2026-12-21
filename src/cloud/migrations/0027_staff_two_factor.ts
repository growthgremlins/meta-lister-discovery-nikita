// The second sign-in step for staff (task dsh-1b, D45: the dashboard goes public).
// staff_users gains the authenticator-app key, encrypted at rest (AES-256-GCM, key derived from the cloud's signing key
// with HKDF, bound to the user id; never the key itself), when 2FA was switched on (null while enrolment is pending or
// never started), and the last TOTP step accepted (a code is never accepted twice, an older one after it neither).
// staff_tokens gains needs_code: a session from the password step that has not yet given its code (it opens only the
// code page). Existing sessions and users are unchanged (no 2FA, needs_code false).
// staff_recovery_codes: 10 single-use recovery codes per user, stored only as an HMAC (never the code).
// The code step's attempt limit reuses dsh-1a's staff_login_failures / staff_login_locks with its own key.
export const sql = `
ALTER TABLE staff_users ADD COLUMN totp_secret_enc text;
ALTER TABLE staff_users ADD COLUMN totp_enabled_at timestamptz;
ALTER TABLE staff_users ADD COLUMN totp_last_step bigint;
ALTER TABLE staff_tokens ADD COLUMN needs_code boolean NOT NULL DEFAULT false;

CREATE TABLE staff_recovery_codes (
  user_id    text NOT NULL REFERENCES staff_users (user_id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz,
  PRIMARY KEY (user_id, code_hash)
);
`;
