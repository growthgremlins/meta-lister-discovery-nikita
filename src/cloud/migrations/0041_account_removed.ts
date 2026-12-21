// A turned-off account can be removed from the dashboard (owner, 2026-12-03: "get rid of all the fake accounts").
// The row and its history stay; a removed account is left out of every account list and can be restored. NULL means
// present. Only a DISABLED account can be removed, so no job is handed out for a removed account.
export const sql = /* sql */ `
ALTER TABLE accounts ADD COLUMN removed_at timestamptz;
`;
