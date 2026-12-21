// Phone numbers and email addresses in a buyer message. Imports nothing: ghl/after-booking.ts reads it, and importing
// conversation.ts there would load the GHL ledger's handler table before its handlers exist.
export const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
export const PHONE = /\+?\d[\d\s().-]{6,}\d/;

/** A phone number as E.164, or null. 10 digits are taken as North American (+1). */
export function toE164(raw: string): string | null {
  const d = raw.replace(/\D/g, '');
  if (raw.trim().startsWith('+')) return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

/** The phone number in a buyer message: the first number-like run as E.164, or invalid when it is not a usable number. */
export function phoneIn(text: string): { phone: string | null; invalid: boolean } {
  const raw = text.replace(EMAIL, ' ').match(PHONE)?.[0];
  if (!raw) return { phone: null, invalid: false };
  const phone = toE164(raw);
  return phone ? { phone, invalid: false } : { phone: null, invalid: true };
}
