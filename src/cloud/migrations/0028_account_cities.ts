// Cities per account (task cty-1-account-cities, D46). account_cities is the admin's ordered list of allowed cities of
// one salesperson account (tenant, dealership and account scoped; at most 20, position 0..19 keeps the order; an
// inactive city stays on the list but is skipped). The service checks the exact label rule (2 to 80 characters of
// letters, spaces and . , ' -); the CHECK here is the backstop: the length, no surrounding blanks, no digits, markup,
// backslash or control characters (inside a Postgres ARE bracket a backslash is written as two, so the SQL text holds
// two). account_city_rotation is the pointer: the position of the city the account's last new listing took (-1: none
// yet); a change of the list moves it to that city's new position (account-locations.ts setAccountCities). Each new CREATE_LISTING locks it FOR UPDATE, takes the next active city after it (wrapping
// round) and moves it in the same transaction that creates the job, so two racing creates take two different cities.
// Accounts without rows are unchanged: no location, the same payload bytes and hash as before.
export const sql = `
CREATE TABLE account_cities (
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  account_id    text NOT NULL REFERENCES accounts(account_id),
  position      integer NOT NULL CHECK (position >= 0 AND position < 20),
  label         text NOT NULL CHECK (
    char_length(label) BETWEEN 2 AND 80 AND label = btrim(label) AND label !~ '[[:cntrl:][:digit:]<>"&/\\\\;:!?@#$%^*()=+_{}|~\`[]'
  ),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, position)
);
CREATE UNIQUE INDEX account_cities_label ON account_cities (account_id, lower(label));

CREATE TABLE account_city_rotation (
  account_id    text PRIMARY KEY REFERENCES accounts(account_id),
  tenant_id     text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id text NOT NULL REFERENCES dealerships(dealership_id),
  last_position integer NOT NULL DEFAULT -1,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
`;
