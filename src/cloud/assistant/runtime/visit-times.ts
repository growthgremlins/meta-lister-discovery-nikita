// Visit times the assistant may suggest when no calendar is connected (owner, 2026-12-04: the assistant's aim is a set
// visit time; it suggests times inside the dealership's hours and does not leave it open-ended). Pure: the hours text,
// the time zone and the instant give the same list. Nothing here books anything.
import { displaySlot, isoInZone, offsetMinutes } from '../../ghl/calendar.js';
import { openDays, timesIn } from './checks.js';

export interface VisitTime {
  /** As a calendar free time is shown: "Friday, December 4 at 10:00 AM CST". */
  display: string;
}

/** The clock times suggested on a day, minutes after midnight. */
const CLOCKS = [10 * 60, 13 * 60, 16 * 60, 18 * 60];
const DAYS_SUGGESTED = 2;
const PER_DAY = 3;
/** Not sooner than this from now, not sooner than this after opening, not later than this before closing. */
const LEAD_MIN = 120;
const AFTER_OPEN_MIN = 30;
const BEFORE_CLOSE_MIN = 90;

/**
 * Up to three times on each of the next two open days. [] when the hours are not one plain opening and closing time
 * (two clock times, at least three hours apart): then nothing is suggested, as before.
 */
export function visitTimes(hours: string | null, timezone: string, nowMs: number): VisitTime[] {
  if (!hours) return [];
  const times = timesIn(hours).map((t) => t.minutes);
  if (times.length !== 2) return [];
  const open = Math.min(...times);
  const close = Math.max(...times);
  if (close - open < 180) return [];
  const days = openDays([hours]);
  const nowLocal = isoInZone(nowMs, timezone);
  const nowMinutes = Number(nowLocal.slice(11, 13)) * 60 + Number(nowLocal.slice(14, 16));
  const [y, mo, d] = nowLocal.slice(0, 10).split('-').map(Number) as [number, number, number];
  const out: VisitTime[] = [];
  let daysUsed = 0;
  for (let offset = 0; offset < 8 && daysUsed < DAYS_SUGGESTED; offset++) {
    const date = new Date(Date.UTC(y, mo - 1, d + offset));
    if (days !== null && !days.has(date.getUTCDay())) continue;
    let onDay = 0;
    for (const clock of CLOCKS) {
      if (clock < open + AFTER_OPEN_MIN || clock > close - BEFORE_CLOSE_MIN) continue;
      if (offset === 0 && clock < nowMinutes + LEAD_MIN) continue;
      if (onDay >= PER_DAY) break;
      const wall = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), Math.floor(clock / 60), clock % 60);
      const ms = wall - offsetMinutes(wall, timezone) * 60_000;
      out.push({ display: displaySlot(ms, timezone) });
      onDay++;
    }
    if (onDay > 0) daysUsed++;
  }
  return out;
}
