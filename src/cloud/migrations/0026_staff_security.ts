// Staff users and sign-in limits (task dsh-1a, D45: the dashboard goes public).
// staff_users gains a switch (status), the one-time password flag (must_change_password: set when an admin adds a user
// or resets a password from the Staff page; the user can do nothing else until they choose their own), and when they
// last signed in. Existing users stay ACTIVE with their own passwords. No column ever holds a password: only the scrypt
// hash in password_hash, as before.
// The limits keep their state here, so they hold across cloud restarts:
//  - staff_login_failures: one row per failed sign-in, keyed by a SHA-256 of the lower-cased email (never the email
//    itself), counted inside the window; unknown emails count exactly like known ones (no account enumeration);
//  - staff_login_locks: an email that reached the limit stays locked until locked_until;
//  - staff_login_buckets: a token bucket per client address (each sign-in attempt takes one token).
export const sql = `
ALTER TABLE staff_users ADD COLUMN status text NOT NULL DEFAULT 'ACTIVE'
  CONSTRAINT staff_users_status_check CHECK (status IN ('ACTIVE', 'DISABLED'));
ALTER TABLE staff_users ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE staff_users ADD COLUMN last_sign_in_at timestamptz;
ALTER TABLE staff_users ADD COLUMN password_changed_at timestamptz;
CREATE INDEX staff_tokens_user_idx ON staff_tokens (user_id);

CREATE TABLE staff_login_failures (
  email_hash text NOT NULL,
  failed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_login_failures_email_idx ON staff_login_failures (email_hash, failed_at);
CREATE INDEX staff_login_failures_at_idx ON staff_login_failures (failed_at);

CREATE TABLE staff_login_locks (
  email_hash   text PRIMARY KEY,
  locked_at    timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz NOT NULL
);

CREATE TABLE staff_login_buckets (
  address    text PRIMARY KEY,
  tokens     double precision NOT NULL,
  throttled  boolean NOT NULL DEFAULT false,  -- true from the first refused attempt until one is allowed again (one audit entry per dry spell)
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_login_buckets_updated_idx ON staff_login_buckets (updated_at);
`;
