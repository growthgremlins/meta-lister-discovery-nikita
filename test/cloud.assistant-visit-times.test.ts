// Visit times from the opening hours (owner, 2026-12-04: the assistant suggests times and does not leave it open-ended).
import { describe, expect, it } from 'vitest';
import { checkDraft, firstFailure } from '../src/cloud/assistant/runtime/checks.js';
import { buildSystemPrompt, type Grounding } from '../src/cloud/assistant/runtime/prompt.js';
import { visitTimes } from '../src/cloud/assistant/runtime/visit-times.js';

const HOURS = 'Sales: Monday to Saturday 8:30 AM to 9:00 PM. Closed Sunday.';
const TZ = 'America/Chicago';
const at = (iso: string) => Date.parse(iso);

describe('visitTimes', () => {
  it('after midnight on a Friday: three times that day and three the next', () => {
    expect(visitTimes(HOURS, TZ, at('2026-12-04T06:10:00Z')).map((v) => v.display)).toEqual([
      'Friday, December 4 at 10:00 AM CST',
      'Friday, December 4 at 1:00 PM CST',
      'Friday, December 4 at 4:00 PM CST',
      'Saturday, December 5 at 10:00 AM CST',
      'Saturday, December 5 at 1:00 PM CST',
      'Saturday, December 5 at 4:00 PM CST',
    ]);
  });
  it('late on a Saturday: no time too soon, Sunday is skipped', () => {
    expect(visitTimes(HOURS, TZ, at('2026-12-05T21:30:00Z')).map((v) => v.display)).toEqual([
      'Saturday, December 5 at 6:00 PM CST',
      'Monday, December 7 at 10:00 AM CST',
      'Monday, December 7 at 1:00 PM CST',
      'Monday, December 7 at 4:00 PM CST',
    ]);
  });
  it('nothing when the hours are missing or not one plain opening and closing time', () => {
    expect(visitTimes(null, TZ, at('2026-12-04T06:10:00Z'))).toEqual([]);
    expect(visitTimes('Open daily.', TZ, at('2026-12-04T06:10:00Z'))).toEqual([]);
    expect(visitTimes('Mon-Fri 9:00 AM to 8:00 PM, Sat 10:00 AM to 6:00 PM', TZ, at('2026-12-04T06:10:00Z'))).toEqual([]);
  });
});

describe('a draft that names a visit time', () => {
  const grounding: Grounding = { vehicle: null, timezone: TZ, hours: HOURS, slots: [], contact: { hasPhone: false, hasEmail: false }, visitTimes: visitTimes(HOURS, TZ, at('2026-12-04T06:10:00Z')) };
  const ctx = { grounding, instructions: '', conversation: [{ from: 'buyer' as const, text: 'How many owners does it have?' }], booked: false, maxDraftChars: 600 };
  it('passes with listed times, fails with another time or a booking claim', () => {
    expect(firstFailure(checkDraft('I will check. Can you come Friday at 10:00 AM or Friday at 1:00 PM?', ctx))).toBeNull();
    expect(firstFailure(checkDraft('Can you come Friday at 11:15 AM?', ctx))?.name).toBe('INVENTED_TIME');
    expect(firstFailure(checkDraft('Can you come Sunday at 10:00 AM?', ctx))?.name).toBe('INVENTED_TIME');
    expect(firstFailure(checkDraft('You are booked for Friday at 10:00 AM.', ctx))?.name).toBe('BOOKING_CLAIM_WITHOUT_BOOKING');
    expect(firstFailure(checkDraft('Sounds good. Friday at 10:00 AM works.', ctx))).toBeNull();
  });
  it('the prompt lists them, asks for two times and puts the phone number after the time', () => {
    const prompt = buildSystemPrompt({ instructions: '', settings: { maxDraftChars: 600 }, exampleSets: [] } as never, grounding);
    expect(prompt).toContain('- Friday, December 4 at 10:00 AM CST');
    expect(prompt).toContain('offer two of the listed times');
    expect(prompt).toContain('Do not ask for a phone number or an email before a time is agreed');
    expect(prompt).not.toContain('When no phone or email is on file, ask for one.');
  });
});
