// Reply review (task dsh-reply-review, owner decision D53). Each account has a reply mode:
// - OFF (default): today's behaviour, byte for byte.
// - REVIEW: when a buyer writes, the assistant drafts one reply and stores it here; nothing reaches the buyer until a
//   signed-in admin presses Send on the dashboard Replies page (which makes the SEND_REPLY job with its approval).
// - AUTO: exactly the pil-5a unattended model reply path, unchanged.
//
// reply_drafts keeps one row per buyer message answered (UNIQUE account + in_reply_to), so the model is called at most
// once per buyer message. States: DRAFTING (a model call is running), PENDING (waiting for a person), SENT (the
// person pressed Send; job_id names the SEND_REPLY job), SKIPPED, STALE (a newer message arrived or the dealer
// answered on Facebook) and FAILED (no draft; reason_code says why, the page shows a box to write by hand).
// text holds the draft (buyer-facing text, never copied to logs or audit data).
export const sql = /* sql */ `
ALTER TABLE accounts ADD COLUMN reply_mode text NOT NULL DEFAULT 'OFF'
  CONSTRAINT accounts_reply_mode CHECK (reply_mode IN ('OFF', 'REVIEW', 'AUTO'));

CREATE TABLE reply_drafts (
  draft_id                        text PRIMARY KEY,
  tenant_id                       text NOT NULL REFERENCES tenants(tenant_id),
  dealership_id                   text NOT NULL REFERENCES dealerships(dealership_id),
  account_id                      text NOT NULL REFERENCES accounts(account_id),
  lead_id                         text NOT NULL REFERENCES leads(lead_id),
  external_thread_id              text NOT NULL,
  in_reply_to_external_message_id text NOT NULL,
  state                           text NOT NULL CONSTRAINT reply_drafts_state
                                    CHECK (state IN ('DRAFTING', 'PENDING', 'SENT', 'SKIPPED', 'STALE', 'FAILED')),
  text                            text,
  intent                          text,
  config_sha256                   text,
  prompt_sha256                   text,
  reason_code                     text,
  edited                          boolean NOT NULL DEFAULT false,
  job_id                          text REFERENCES jobs(job_id),
  decided_by                      text REFERENCES staff_users(user_id),
  decided_at                      timestamptz,
  created_at                      timestamptz NOT NULL DEFAULT now(),
  updated_at                      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, in_reply_to_external_message_id)
);
CREATE INDEX reply_drafts_tenant_state ON reply_drafts (tenant_id, state);
CREATE INDEX reply_drafts_lead ON reply_drafts (lead_id);
`;
