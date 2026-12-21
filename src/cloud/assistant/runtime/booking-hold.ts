// The held time of a conversation (#361, migration 0047). When the buyer agrees to a calendar time and no phone is on
// file, the runtime books nothing yet: it holds the agreed slot start and the agreeing buyer message on the lead and asks
// for the buyer's full name and cell number. The turn that brings the phone books the held slot (the slot is read again
// first). A hold reserves nothing in GHL. Every read and write is scoped to the conversation's tenant, dealership and lead.
import type { Cloud } from '../../context.js';
import { resultOfRow } from '../../ghl/booking.js';
import type { AppointmentRow } from '../../ghl/booking-ops.js';
import type { GhlSlot } from '../../ghl/contracts.js';

export interface BookingHold {
  /** The held slot's start as the calendar listed it. */
  slotStart: string;
  /** The buyer message that agreed to it: the booking's agreement and its request id. */
  messageId: string;
  /** How often the name was asked for again after the phone arrived (at most once, then the thread's display name). */
  nameAsks: number;
  /** How often an invalid phone was asked for again (at most once, then the conversation pauses). */
  phoneAsks: number;
}

export interface HoldScope {
  tenantId: string;
  dealershipId: string;
  leadId: string;
}

const WHERE = 'lead_id = $1 AND tenant_id = $2 AND dealership_id = $3';
const args = (s: HoldScope) => [s.leadId, s.tenantId, s.dealershipId];

export async function readHold(cloud: Cloud, s: HoldScope): Promise<BookingHold | null> {
  const row = await cloud.db.one<{ booking_hold_slot_start: string | null; booking_hold_message_id: string | null; booking_name_asks: number; booking_phone_asks: number }>(
    `SELECT booking_hold_slot_start, booking_hold_message_id, booking_name_asks, booking_phone_asks FROM leads WHERE ${WHERE}`,
    args(s),
  );
  if (!row?.booking_hold_slot_start || !row.booking_hold_message_id) return null;
  return { slotStart: row.booking_hold_slot_start, messageId: row.booking_hold_message_id, nameAsks: Number(row.booking_name_asks), phoneAsks: Number(row.booking_phone_asks) };
}

/** Holds this slot for the buyer (a new agreement replaces an older hold and its counters). */
export async function setHold(cloud: Cloud, s: HoldScope, slotStart: string, messageId: string): Promise<void> {
  await cloud.db.query(
    `UPDATE leads SET booking_hold_slot_start = $4, booking_hold_message_id = $5, booking_hold_at = now(), booking_name_asks = 0, booking_phone_asks = 0, updated_at = now() WHERE ${WHERE}`,
    [...args(s), slotStart, messageId],
  );
}

export async function clearHold(cloud: Cloud, s: HoldScope): Promise<void> {
  await cloud.db.query(
    `UPDATE leads SET booking_hold_slot_start = NULL, booking_hold_message_id = NULL, booking_hold_at = NULL, booking_name_asks = 0, booking_phone_asks = 0, updated_at = now() WHERE ${WHERE}`,
    args(s),
  );
}

/**
 * The state of our own booking of the held time: the appointment row a turn made under `ai-book:<agreement message id>`
 * (scoped to the lead's tenant, dealership and lead), or null when no turn booked it.
 */
export async function heldBookingState(cloud: Cloud, s: HoldScope, messageId: string): Promise<string | null> {
  const row = await cloud.db.one<{ state: string }>('SELECT state FROM ghl_appointments WHERE request_id = $4 AND lead_id = $1 AND tenant_id = $2 AND dealership_id = $3', [
    ...args(s),
    `ai-book:${messageId}`,
  ]);
  return row?.state ?? null;
}

/** The lead's booked visit that has not ended, or null. One that staff moved, cancelled or deleted in GHL does not count. */
export async function standingVisit(cloud: Cloud, s: HoldScope, now: number): Promise<{ slot: GhlSlot; appointmentId: string; requestId: string } | null> {
  const row = await cloud.db.one<AppointmentRow>(`SELECT * FROM ghl_appointments WHERE ${WHERE} AND state = 'BOOKED' AND NOT changed_externally AND slot_end > $4 ORDER BY slot_start LIMIT 1`, [
    ...args(s),
    new Date(now).toISOString(),
  ]);
  const booked = row ? resultOfRow(row) : null;
  return row && booked?.ok ? { slot: booked.slot, appointmentId: row.appointment_id, requestId: row.request_id } : null;
}

/** Counts one more ask for the name or for a valid phone. */
export async function countAsk(cloud: Cloud, s: HoldScope, what: 'name' | 'phone'): Promise<void> {
  const column = what === 'name' ? 'booking_name_asks' : 'booking_phone_asks';
  await cloud.db.query(`UPDATE leads SET ${column} = ${column} + 1, updated_at = now() WHERE ${WHERE}`, args(s));
}
