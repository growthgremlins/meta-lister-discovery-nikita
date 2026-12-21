// The listing a buyer asked about, as the Facebook thread shows it (task ai-8). For a conversation about a listing the
// salesperson posted himself (not one of ours), the inbox report may carry its title and price; they are stored on the
// lead so a REVIEW draft can name that vehicle and that listed price, marked as not checked against inventory. Both
// stay NULL for leads about our own listings and for reports from a worker that does not send them.
export const sql = /* sql */ `
ALTER TABLE leads ADD COLUMN listed_title text;
ALTER TABLE leads ADD COLUMN listed_price_cents integer
  CONSTRAINT leads_listed_price_positive CHECK (listed_price_cents IS NULL OR listed_price_cents > 0);
`;
