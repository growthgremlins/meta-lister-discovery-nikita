// The time a buyer agreed to, held until the buyer's name and cell number are in (#361, owner directive 2026-12-06).
// The conversation runtime no longer books on the agreement turn when no phone is on file: it holds the agreed slot here
// and asks for the name and cell; the turn that brings the phone makes the GHL contact, books the held slot and verifies
// it. Nothing is reserved in GHL by a hold: the slot is read again before the booking.
//
// booking_hold_slot_start: the held slot's start as the calendar listed it (ISO with offset), or NULL for no hold.
// booking_hold_message_id: the buyer message that agreed to it (the booking's agreement and request id), or NULL.
// booking_hold_at: when the hold was recorded.
// booking_name_asks / booking_phone_asks: how often the name was asked for again after the phone arrived, and how often
// an invalid phone was asked for again (each at most once; reset with the hold).
export const sql = /* sql */ `
ALTER TABLE leads ADD COLUMN booking_hold_slot_start text NULL;
ALTER TABLE leads ADD COLUMN booking_hold_message_id text NULL;
ALTER TABLE leads ADD COLUMN booking_hold_at timestamptz NULL;
ALTER TABLE leads ADD COLUMN booking_name_asks integer NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN booking_phone_asks integer NOT NULL DEFAULT 0;
`;
