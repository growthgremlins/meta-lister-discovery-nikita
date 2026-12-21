// Time and slot helpers for GHL booking (task ghl-3, T-G25 and the parsing half of T-G14). Pure Intl, no network.
// SIMULATED, testmarket only.
import { describe, expect, it } from 'vitest';
import { displaySlot, isoInZone, offsetMinutes, parseFreeSlots, slotIdOf, slotOf } from '../src/cloud/ghl/calendar.js';

const CHI = 'America/Chicago';
const IND = 'America/Indiana/Indianapolis';
const at = (iso: string) => Date.parse(iso);

describe('T-G25 time: offsets from Intl, DST in Chicago and Indianapolis', () => {
  it('Chicago falls back on 2026-11-01: 01:30 happens twice, with -05:00 then -06:00', () => {
    expect(offsetMinutes(at('2026-11-01T06:30:00Z'), CHI)).toBe(-300);
    expect(offsetMinutes(at('2026-11-01T07:30:00Z'), CHI)).toBe(-360);
    expect(isoInZone(at('2026-11-01T06:30:00Z'), CHI)).toBe('2026-11-01T01:30:00-05:00');
    expect(isoInZone(at('2026-11-01T07:30:00Z'), CHI)).toBe('2026-11-01T01:30:00-06:00');
  });

  it('Chicago springs forward on 2027-03-14: 01:30 CST is followed by 03:00 CDT', () => {
    expect(isoInZone(at('2027-03-14T07:30:00Z'), CHI)).toBe('2027-03-14T01:30:00-06:00');
    expect(isoInZone(at('2027-03-14T08:00:00Z'), CHI)).toBe('2027-03-14T03:00:00-05:00');
  });

  it('a slot that crosses the change ends at start + duration, formatted with its own offset (T5)', () => {
    const fall = slotOf('calX', at('2026-11-01T06:30:00Z'), 60, CHI);
    expect(fall.start).toBe('2026-11-01T01:30:00-05:00');
    expect(fall.end).toBe('2026-11-01T01:30:00-06:00');
    expect(Date.parse(fall.end) - Date.parse(fall.start)).toBe(3_600_000);
    const spring = slotOf('calX', at('2027-03-14T07:30:00Z'), 60, CHI);
    expect(spring.start).toBe('2027-03-14T01:30:00-06:00');
    expect(spring.end).toBe('2027-03-14T03:30:00-05:00');
  });

  it('America/Indiana/Indianapolis keeps Eastern time with DST', () => {
    expect(isoInZone(at('2026-11-01T05:30:00Z'), IND)).toBe('2026-11-01T01:30:00-04:00');
    expect(isoInZone(at('2026-11-01T06:30:00Z'), IND)).toBe('2026-11-01T01:30:00-05:00');
    expect(isoInZone(at('2027-03-14T07:30:00Z'), IND)).toBe('2027-03-14T03:30:00-04:00');
  });

  it('display text names the weekday, date, time and zone abbreviation', () => {
    expect(displaySlot(at('2026-11-12T16:00:00Z'), CHI)).toBe('Thursday, November 12 at 10:00 AM CST');
    expect(displaySlot(at('2026-11-01T06:30:00Z'), CHI)).toBe('Sunday, November 1 at 1:30 AM CDT');
    expect(displaySlot(at('2026-11-01T07:30:00Z'), CHI)).toBe('Sunday, November 1 at 1:30 AM CST');
  });
});

describe('slot ids', () => {
  it('are stable, at most 16 characters, and change with calendar, instant or duration', () => {
    const a = slotIdOf('calA', at('2026-11-12T16:00:00Z'), 60);
    expect(a).toMatch(/^g[a-z2-7]{11}$/);
    expect(a.length).toBeLessThanOrEqual(16);
    expect(slotIdOf('calA', at('2026-11-12T16:00:00.000Z'), 60)).toBe(a);
    expect(slotIdOf('calB', at('2026-11-12T16:00:00Z'), 60)).not.toBe(a);
    expect(slotIdOf('calA', at('2026-11-12T17:00:00Z'), 60)).not.toBe(a);
    expect(slotIdOf('calA', at('2026-11-12T16:00:00Z'), 30)).not.toBe(a);
  });
});

describe('T-G14 parsing free slots', () => {
  it('keeps only YYYY-MM-DD keys and sorts the instants', () => {
    const r = parseFreeSlots(
      { '2026-11-13': { slots: ['2026-11-13T10:00:00-06:00'] }, '2026-11-12': { slots: ['2026-11-12T09:00:00-06:00'] }, traceId: 'x', _dates_: { slots: ['junk'] } },
      CHI,
    );
    expect(r).toEqual({ ok: true, startsMs: [at('2026-11-12T15:00:00Z'), at('2026-11-13T16:00:00Z')] });
  });

  it('one bad slot rejects the whole response', () => {
    expect(parseFreeSlots({ '2026-11-12': { slots: ['2026-11-12T09:00:00-06:00', 'not-a-time'] } }, CHI)).toMatchObject({ ok: false, code: 'MALFORMED' });
    expect(parseFreeSlots({ '2026-11-12': { slots: 'nope' } }, CHI)).toMatchObject({ ok: false, code: 'MALFORMED' });
    expect(parseFreeSlots('nope', CHI)).toMatchObject({ ok: false, code: 'MALFORMED' });
  });

  it('a slot whose offset is not the zone offset at that instant rejects the response (T3)', () => {
    expect(parseFreeSlots({ '2026-11-12': { slots: ['2026-11-12T09:00:00+00:00'] } }, CHI)).toMatchObject({ ok: false, code: 'OFFSET_MISMATCH' });
    expect(parseFreeSlots({ '2026-11-12': { slots: ['2026-11-12T10:00:00-05:00'] } }, CHI)).toMatchObject({ ok: false, code: 'OFFSET_MISMATCH' });
    // The repeated 01:30 on the fall-back day is fine with either offset: both are right at their own instant.
    expect(parseFreeSlots({ '2026-11-01': { slots: ['2026-11-01T01:30:00-05:00', '2026-11-01T01:30:00-06:00'] } }, CHI)).toMatchObject({ ok: true });
  });
});
