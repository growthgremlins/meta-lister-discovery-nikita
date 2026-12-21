// Mark sold and the sold follow-up (task sold-1-mark-sold-cloud, owner decisions D56/D57, docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md).
//
// vehicle_sales records that staff marked a vehicle sold: the vehicle, the listing and the account (salesperson) it
// sold through if known, the buyer's name as staff typed it (personal data: it is shown to authorized staff only and is
// never copied to a log, an audit entry, a job, an alert or a message to another buyer), the buyer's conversation if
// staff picked one, who recorded it and when. At most one active sale per vehicle (the partial unique index): a second
// "mark sold" returns the first sale. Staff may undo it the same day (dealership time): undone_at and undone_by are set,
// the row stays, and a new sale may be recorded afterwards.
//
// reply_drafts gains a kind: REPLY (every existing row, today's reply review) or SOLD_FOLLOW_UP (one per other buyer
// who asked about the sold vehicle, UNIQUE per sale and lead). A follow-up answers no single buyer message: its
// in_reply_to_external_message_id is the synthetic "sold:<sale_id>:<lead_id>" (keeps the 0036 UNIQUE), and
// anchor_external_message_id is the newest message of the thread when it was drafted (a newer one means redraft).
// Additive: existing rows become kind REPLY with no sale and no anchor, and older code that never names a kind keeps working.
export const sql = /* sql */ `
CREATE TABLE vehicle_sales (
  sale_id        text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id  text NOT NULL REFERENCES dealerships(dealership_id),
  vehicle_id     text NOT NULL REFERENCES vehicles(vehicle_id),
  listing_id     text REFERENCES listings(listing_id),
  account_id     text REFERENCES accounts(account_id),
  buyer_name     text NOT NULL CONSTRAINT vehicle_sales_buyer_name CHECK (length(buyer_name) BETWEEN 1 AND 120),
  buyer_lead_id  text REFERENCES leads(lead_id),
  recorded_by    text NOT NULL,
  sold_at        timestamptz NOT NULL,
  undone_at      timestamptz,
  undone_by      text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX vehicle_sales_one_active ON vehicle_sales (vehicle_id) WHERE undone_at IS NULL;
CREATE INDEX vehicle_sales_dealership ON vehicle_sales (tenant_id, dealership_id, sold_at);

ALTER TABLE reply_drafts ADD COLUMN kind text NOT NULL DEFAULT 'REPLY'
  CONSTRAINT reply_drafts_kind CHECK (kind IN ('REPLY', 'SOLD_FOLLOW_UP'));
ALTER TABLE reply_drafts ADD COLUMN sale_id text REFERENCES vehicle_sales(sale_id);
ALTER TABLE reply_drafts ADD COLUMN anchor_external_message_id text;
ALTER TABLE reply_drafts ADD CONSTRAINT reply_drafts_follow_up_sale CHECK ((kind = 'SOLD_FOLLOW_UP') = (sale_id IS NOT NULL));
CREATE UNIQUE INDEX reply_drafts_one_follow_up ON reply_drafts (sale_id, lead_id) WHERE sale_id IS NOT NULL;
`;
