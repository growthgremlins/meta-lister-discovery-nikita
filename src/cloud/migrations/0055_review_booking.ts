// Book and send in REVIEW (issue #482, owner decisions D-a, D-b, D-c of 2026-12-12; D98).
//
// accounts.review_booking: the per-account switch, off by default. Off, REVIEW is exactly as before (a draft that names
// a time is refused BOOKING_NOT_IN_REVIEW, no calendar read). On, a REVIEW draft may offer real free times, and when the
// buyer agrees to one with a phone known, the draft becomes a booking proposal: nothing is booked or written to GHL until
// a person presses Book and send on the Replies page.
//
// reply_drafts gains the proposal and the booking:
// - proposal_*: the slot the AI proposes (its start as the calendar listed it, with the offset; its display; its
//   calendar), the buyer message that agreed (messages.message_id), the buyer message the phone was read from (null when
//   the lead already has a GHL contact) and the buyer's own name as the model read it from a buyer message. No phone or
//   email is stored here: the phone is read again from its message at Book time.
// - approved_text / approved_sha256: the exact confirmation text a person approved (decided_by, decided_at say who and
//   when; edited says whether it differs from the AI's text, which stays in text for training).
// - appointment_id: the ghl_appointments row booked under request id = draft id; booking_verified_at: when the
//   independent read by appointment id matched (calendar, start, contact).
// New states: BOOKING (approved, being booked or the booking is being checked), BOOKED (booked and verified, the
// confirmation not queued yet) and BOOKING_FAILED (not booked; reason_code says why; nothing was sent).
export const sql = /* sql */ `
ALTER TABLE accounts ADD COLUMN review_booking boolean NOT NULL DEFAULT false;

ALTER TABLE reply_drafts DROP CONSTRAINT reply_drafts_state;
ALTER TABLE reply_drafts ADD CONSTRAINT reply_drafts_state
  CHECK (state IN ('DRAFTING', 'PENDING', 'SENT', 'SKIPPED', 'STALE', 'FAILED', 'BOOKING', 'BOOKED', 'BOOKING_FAILED'));

ALTER TABLE reply_drafts ADD COLUMN proposal_slot_start text;
ALTER TABLE reply_drafts ADD COLUMN proposal_slot_display text;
ALTER TABLE reply_drafts ADD COLUMN proposal_calendar_id text;
ALTER TABLE reply_drafts ADD COLUMN proposal_agreement_message_id text;
ALTER TABLE reply_drafts ADD COLUMN proposal_contact_message_id text;
ALTER TABLE reply_drafts ADD COLUMN proposal_buyer_name text;
ALTER TABLE reply_drafts ADD COLUMN approved_text text;
ALTER TABLE reply_drafts ADD COLUMN approved_sha256 text;
ALTER TABLE reply_drafts ADD COLUMN appointment_id text REFERENCES ghl_appointments(appointment_id);
ALTER TABLE reply_drafts ADD COLUMN booking_verified_at timestamptz;

-- A proposal is a plain reply with its slot and its agreement; a booking state needs a proposal and an approval.
ALTER TABLE reply_drafts ADD CONSTRAINT reply_drafts_proposal_complete
  CHECK ((proposal_slot_start IS NULL) = (proposal_agreement_message_id IS NULL) AND (proposal_slot_start IS NULL OR kind = 'REPLY'));
ALTER TABLE reply_drafts ADD CONSTRAINT reply_drafts_booking_needs_approval
  CHECK (state NOT IN ('BOOKING', 'BOOKED', 'BOOKING_FAILED') OR (proposal_slot_start IS NOT NULL AND approved_sha256 IS NOT NULL));
ALTER TABLE reply_drafts ADD CONSTRAINT reply_drafts_booked_has_appointment
  CHECK (state <> 'BOOKED' OR (appointment_id IS NOT NULL AND booking_verified_at IS NOT NULL));
CREATE INDEX reply_drafts_appointment ON reply_drafts (appointment_id) WHERE appointment_id IS NOT NULL;
`;
