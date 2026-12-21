// Time and slot helpers for GHL booking (task ghl-3, spec 12.2 T1 to T5). Pure functions over Intl: no date library,
// no network, no clock. Every instant is epoch milliseconds; every zone is an IANA name.
import { createHash } from 'node:crypto';

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();
const partFormatters = new Map<string, Intl.DateTimeFormat>();
const displayFormatters = new Map<string, Intl.DateTimeFormat>();

function cached(map: Map<string, Intl.DateTimeFormat>, tz: string, make: () => Intl.DateTimeFormat): Intl.DateTimeFormat {
  let f = map.get(tz);
  if (!f) {
    f = make();
    map.set(tz, f);
  }
  return f;
}

/** True when Intl knows the zone. */
export function isValidZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The zone's UTC offset in minutes at that instant (T3), read from Intl's longOffset ("GMT-05:00", or "GMT" for 0). */
export function offsetMinutes(ms: number, tz: string): number {
  const f = cached(offsetFormatters, tz, () => new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }));
  const name = f.formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/.exec(name);
  if (!m) throw new Error(`unexpected zone offset ${name}`);
  if (!m[1]) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === '-' ? -minutes : minutes;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** ISO 8601 local time with the zone's own offset at that instant, e.g. 2026-11-01T01:30:00-06:00. */
export function isoInZone(ms: number, tz: string): string {
  const f = cached(
    partFormatters,
    tz,
    () => new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  );
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(ms))) parts[p.type] = p.value;
  return `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}${formatOffset(offsetMinutes(ms, tz))}`;
}

/** The local calendar date (YYYY-MM-DD) at that instant. */
export function dateInZone(ms: number, tz: string): string {
  return isoInZone(ms, tz).slice(0, 10);
}

/** Display text for staff and buyers: "Thursday, November 12 at 10:00 AM CST". */
export function displaySlot(ms: number, tz: string): string {
  const f = cached(
    displayFormatters,
    tz,
    () => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }),
  );
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(ms))) parts[p.type] = p.value;
  return `${parts['weekday']}, ${parts['month']} ${parts['day']} at ${parts['hour']}:${parts['minute']} ${parts['dayPeriod']} ${parts['timeZoneName']}`;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Buffer): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** Stable slot id: "g" + base32(sha256(calendar_id|start UTC ISO|duration)) cut to 11 characters (12 in total). */
export function slotIdOf(calendarId: string, startMs: number, durationMin: number): string {
  const digest = createHash('sha256').update(`${calendarId}|${new Date(startMs).toISOString()}|${durationMin}`).digest();
  return 'g' + base32(digest).slice(0, 11);
}

export interface SlotTimes {
  slotId: string;
  /** ISO with the start instant's own offset. */
  start: string;
  /** start + duration (T5), with the end instant's own offset. */
  end: string;
  display: string;
  startMs: number;
  endMs: number;
}

export function slotOf(calendarId: string, startMs: number, durationMin: number, tz: string): SlotTimes {
  const endMs = startMs + durationMin * 60_000;
  return { slotId: slotIdOf(calendarId, startMs, durationMin), start: isoInZone(startMs, tz), end: isoInZone(endMs, tz), display: displaySlot(startMs, tz), startMs, endMs };
}

export type FreeSlotsParse = { ok: true; startsMs: number[] } | { ok: false; code: 'MALFORMED' | 'OFFSET_MISMATCH'; detail: string };

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const SLOT_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an E-20 free-slots answer. Only YYYY-MM-DD keys count (GHL adds others, such as traceId). One malformed slot
 * rejects the whole answer, and so does a slot whose offset is not the zone's offset at that instant (T3): a wrong
 * offset means GHL and we disagree about the zone, and no time from that answer may be offered.
 */
export function parseFreeSlots(body: unknown, tz: string): FreeSlotsParse {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, code: 'MALFORMED', detail: 'body is not an object' };
  const starts = new Set<number>();
  for (const [key, day] of Object.entries(body as Record<string, unknown>)) {
    if (!DATE_KEY.test(key)) continue;
    const slots = (day as { slots?: unknown } | null)?.slots;
    if (typeof day !== 'object' || day === null || !Array.isArray(slots)) return { ok: false, code: 'MALFORMED', detail: `day ${key} has no slots array` };
    for (const raw of slots) {
      if (typeof raw !== 'string') return { ok: false, code: 'MALFORMED', detail: `day ${key} has a non-string slot` };
      const m = SLOT_ISO.exec(raw);
      const ms = m ? Date.parse(raw) : NaN;
      if (!m || !Number.isFinite(ms)) return { ok: false, code: 'MALFORMED', detail: `day ${key} has an unreadable slot` };
      const off = m[7] === 'Z' ? 0 : (m[7]!.startsWith('-') ? -1 : 1) * (Number(m[7]!.slice(1, 3)) * 60 + Number(m[7]!.slice(4, 6)));
      if (off !== offsetMinutes(ms, tz)) return { ok: false, code: 'OFFSET_MISMATCH', detail: `slot offset ${m[7]} is not the ${tz} offset at that instant` };
      starts.add(ms);
    }
  }
  return { ok: true, startsMs: [...starts].sort((a, b) => a - b) };
}
