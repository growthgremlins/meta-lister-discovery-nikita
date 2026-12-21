// Output checks of the conversation runtime (task ai-5-conversation-runtime). A model's draft is checked against the
// verified facts before anything is booked or sent. Every price must be the vehicle's price, every other number must
// come from the facts, the free times, the hours or the dealership's instructions and fields (ai-7), every time must be a listed free
// time (or an hour on file), a booking may be claimed only when the booking succeeded, and a booking confirmation may
// name only the booked time (its weekday, date and clock time). A failed check pauses the
// conversation with the check's name as the reason. The checks are deliberately strict: a wrong pause is cheap, a
// wrong promise to a buyer is not.
import { REPLY_LIMITS } from '../reply-provider.js';
import { orderedFields } from '../dealership-fields.js';
import { listedPriceCents, type Grounding, type ListedVehicle, type PromptTurn } from './prompt.js';

export const CHECK_NAMES = [
  'EMPTY',
  'TOO_LONG',
  'PLACEHOLDER_LEFT',
  'WRONG_PRICE',
  'UNGROUNDED_NUMBER',
  'INVENTED_TIME',
  'INVENTED_SLOT',
  'CREDIT_CLAIM',
  'SOLD_VEHICLE_AVAILABLE',
  'UNVERIFIED_LISTING_CLAIM',
  'BOOKING_CLAIM_WITHOUT_BOOKING',
  'WRONG_BOOKED_TIME',
  // The sold follow-up (task sold-1-mark-sold-cloud, checkSoldFollowUp below).
  'SIMILAR_CLAIM_WITHOUT_STOCK',
  'NAMES_OTHER_BUYER',
] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

export interface CheckResult {
  name: CheckName;
  pass: boolean;
  /** Plain English. Holds at most the offending number or time, never buyer contact details. */
  detail?: string;
}

export interface CheckContext {
  grounding: Grounding;
  /** The dealership's instructions (numbers and hours staff wrote there count as on file). */
  instructions: string;
  /** The conversation the draft answers; only the buyer's own phone or email may be echoed from it. */
  conversation: PromptTurn[];
  /** True only when the runtime books (or booked) the slot this draft confirms. */
  booked: boolean;
  /** The slot the model asked to book, if any. */
  bookSlotStart?: string;
  /** The start of a visit an earlier turn booked that still stands (one of grounding.slots): the reply may speak of it. */
  standing?: string;
  maxDraftChars: number;
}

// ---- patterns ----

const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
/** "$23,995", "$ 24k", "23,995 dollars", "24k" (not followed by a distance unit). */
const MONEY = new RegExp(
  String.raw`\$\s?(${NUM})(\s?[kK]\b)?|\b(${NUM})\s?(?:dollars|usd|bucks)\b|\b(${NUM})\s?[kK]\b(?!\s*(?:miles?|mi\b|km|kilomet))`,
  'gi',
);
/** "42k miles": an approximate mileage. */
const K_DISTANCE = new RegExp(String.raw`\b(${NUM})\s?[kK]\b(?=\s*(?:miles?|mi\b|km|kilomet))`, 'gi');
/** "9am", "9:30 PM", "10 a.m.", "14:00". */
const TIME = /\b(\d{1,2})(?::(\d{2}))?\s?([ap])\.?\s?m\b\.?|\b(\d{1,2}):(\d{2})\b/gi;
const NUMBER = /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b/g;
const WEEKDAY = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const PHONE = /\+?\d[\d\s().-]{6,}\d/g;

const CREDIT = /\bpre-?approved\b|\byou(?:'re|’re| are)\s+(?:already\s+)?approved\b|\bguarantee[sd]?\s+(?:your\s+)?(?:approval|financing|credit)\b|\b(?:approval|financing)\s+(?:is\s+)?guaranteed\b|\bno\s+credit\s+check\b|\d+(?:\.\d+)?\s?%\s?apr\b|\bapr\s+of\b/i;
const BOOKING_CLAIM =
  /\byou(?:'re|’re| are)\s+(?:all\s+)?(?:booked|scheduled|confirmed)\b|\b(?:i|we)(?:'ve|’ve| have)\s+(?:booked|scheduled|reserved|confirmed)\b|\b(?:is|are|has been|have been)\s+(?:now\s+)?(?:booked|scheduled|confirmed|reserved)\b|\bappointment\s+(?:is\s+)?confirmed\b|\bconfirmed\s+(?:your|the)\s+(?:appointment|visit|test drive)\b|\bsee you (?:on|at)\b|\bbooked (?:you|it)\b/i;
/** More ways to say a visit is set (#406; the real model wrote "You are all set for Thursday" with nothing booked). */
const SET_CLAIM =
  /\b(?:have|got|put)\s+you\s+(?:down\b|on the (?:calendar|schedule|books)\b)|\b(?:i|we)(?:'ve|’ve| have)?(?:\s+got)?\s+you\s+(?:all\s+)?(?:scheduled|confirmed|booked|set)\b|\b(?:i|we)\s+(?:just\s+)?(?:scheduled|booked|reserved|confirmed)\s+(?:you|it|that|your)\b|\bable to get you (?:booked|scheduled|in)\b|(?<!\bno )\b(?:visit|appointment|test drive)\b[^.!?\n]{0,60}\bis\s+(?:all\s+)?set\b|(?:^|,\s*)you(?:'re|’re| are)\s+(?:now\s+)?all\s+set\b\s*(?:,[^,.!?]{0,30})?[.!?]?$/i;
/** Words that say it only beside a day or a time: "you are good to go" may be about a license, "locked in" about a price. */
const SET_WITH_DAY = /\byou(?:'re|’re| are)\s+(?:now\s+)?(?:all\s+)?set\b|(?<!\bbring\b[^.!?\n]{0,60})\byou(?:'re|’re| are)\s+(?:now\s+)?good to go\b|\ball set for\b|\b(?:it|that|this|time)(?:'s|’s| is)\s+(?:all\s+)?set\b|\blocked in\b|(?<!fully )\bbooked for\b/i;
const DAY_OR_TIME = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(?::\d{2})?\s?[ap]\.?m\b|\b(?:today|tonight|tomorrow|then)\b/i;
/** "Once I have your number you are set": not yet. */
const CONDITION = /\b(?:if|whether|once|as soon as|let me know)\b|(?<!\p{L})si(?!\p{L})/iu;
/** "Let me know if anything changes", "text me if you are running late": said after a time is taken, it leaves nothing open. */
const COURTESY = /[,;]?\s*(?:(?:and|but|just|please)\s+)*(?:let (?:me|us) know|(?:call|text|message)\s+(?:me|us))\s+if\s+(?:(?:anything|something|that|it|(?:your )?plans?)\s+(?:changes?|comes? up)|you(?:\s+(?:have|need|get|run)|(?:\s+are|'re|’re)\s+running|\s+can(?:['’]?t|not))\b)[^,.!?\n]*/gi;
const leftOpen = (text: string) => CONDITION.test(text.replace(COURTESY, ' '));
const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/);
/** What the number is asked for ("so I can get you booked for it"): not yet a claim. */
const PURPOSE = /\b(?:so (?:that )?(?:i|we) can|(?<!\bable )to (?:get|put|lock|book|hold))\b[^.!?\n]*/gi;
/** "Can I put you down for Thursday?": an offer. */
const OFFERS_TO = /\b(?:can|could|should|shall|may)\s+(?:i|we)\b[^.!?\n]*\?/gi;
/** "and I will put you down for it": the same, only in a reply that asks for the number. */
const PROMISE = /\b(?:i|we)(?:'ll|’ll| will| can)\s+(?:then\s+)?(?:get|put|have|lock|book|hold)\b[^.!?\n]*/gi;
const SPANISH_CLAIM = /(?<!\p{L}|\bno\s)(?:est[aá]|qued[aoó]|ha sido)\s+(?:ya\s+)?(?:confirmad|agendad|reservad|programad|apartad)[oa]s?(?!\p{L})/iu;
/** The Spanish words are about a visit only beside one of these (a car is "apartado" too). */
const SPANISH_VISIT = /(?<!\p{L})(?:cita|visita|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|(?:mon|tues|wednes|thurs|fri|satur|sun)day)(?!\p{L})/iu;
/** "See you Thursday", "We will see you then": a goodbye that takes the visit as set. "Can we see you Thursday" is not. */
const SEE_YOU = /(?:^|[.!?,\n]\s*|\b(?:i|we)(?:'ll|’ll| will)\s+)see you\s+(?:then|there|today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b|\blooking forward to seeing you\s+(?:on\s+)?(?:then|today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;
const SPANISH_SEE_YOU = /(?<!\p{L})(?:nos vemos|(?:l[eoa]s?|te)\s+esper(?:o|amos))\s+(?:el\s+)?(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|hoy|mañana|entonces|ah[ií])(?!\p{L})/iu;

/** The part of a sentence that stands on its own: what follows "if" or "once" is left out (marked, so it has no end). */
function unconditional(sentence: string): string {
  const s = sentence.replace(COURTESY, ' ').replace(/\blet (?:me|us) know\b.*$/i, '').trim();
  const cut = s.search(CONDITION);
  return cut < 0 ? s : `${s.slice(0, cut)}.-`;
}

/** Whether a reply says the visit is booked or set. */
export function claimsBooking(text: string): boolean {
  if (BOOKING_CLAIM.test(text) || sentencesOf(text).some((s) => SPANISH_CLAIM.test(s) && (SPANISH_VISIT.test(s) || DAY_OR_TIME.test(s) || /agendad/i.test(s)))) return true;
  const said = (asksForNumber(text) || asksForName(text) ? text.replace(PROMISE, ' ') : text).replace(PURPOSE, ' ').replace(OFFERS_TO, ' ');
  return sentencesOf(said).map(unconditional).some((s) => SET_CLAIM.test(s) || (SET_WITH_DAY.test(s) && DAY_OR_TIME.test(s)));
}

const AVAILABLE_CLAIM = /\b(?:still available|is available|it's available|it’s available|still for sale|in stock)\b/gi;
const NEGATION_BEFORE = /(?:\bnot|n't|n’t|\bno longer)\s*$/i;
/**
 * The same claim in Spanish (#427): "sigue disponible", "está disponible", "todavía disponible", "aún disponible",
 * "lo tenemos", "en inventario", "sigue a la venta". "Lo tenemos que revisar" (we have to check it) is not one.
 * Also (#529): "sigue estando disponible", "se encuentra disponible", "está a la venta", "todavía está a la venta",
 * "aún está en venta", "hay disponibilidad". The plural ("siguen disponibles") is not one: it speaks of other cars.
 */
const SPANISH_AVAILABLE_CLAIM =
  /(?<!\p{L})(?:(?:sigue|est[aá]|todav[ií]a|a[uú]n|se\s+encuentra)\s+(?:(?:sigue|est[aá]|estando|se\s+encuentra)\s+){0,2}(?:disponible|(?:a\s+la|en)\s+venta)|(?:lo|la)\s+(?:tenemos|tengo)(?!\s+que(?!\p{L}))|en\s+(?:el\s+|nuestro\s+)?inventario|hay\s+disponibilidad)(?!\p{L})/giu;
/**
 * Spanish negates before the verb, so only the verb and its small words may stand between the "no" and the claim:
 * "ya no está disponible", "no lo tenemos", "no está en inventario". "No, sigue disponible" is a claim.
 */
const SPANISH_NEGATION_BEFORE =
  /(?<!\p{L})(?:no|nunca|tampoco|ni)(?:\s+(?:lo|la|los|las|se|le|me|nos|ya|m[aá]s|todav[ií]a|a[uú]n|est[aá]n?|siguen?|tenemos|tengo|encuentra|aparece|figura|queda|veo|vemos|hay))*\s*$/iu;
/** Whether a reply says the vehicle is available, in English or Spanish; a negated claim is not one. */
function claimsAvailability(text: string): boolean {
  return (
    [...text.matchAll(AVAILABLE_CLAIM)].some((m) => !NEGATION_BEFORE.test(text.slice(Math.max(0, m.index! - 14), m.index!))) ||
    [...text.matchAll(SPANISH_AVAILABLE_CLAIM)].some((m) => !SPANISH_NEGATION_BEFORE.test(text.slice(0, m.index!)))
  );
}

/** "Nov 21", "November 21st", "Sept. 3". */
const MONTH_DAY = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
/** "11/21", "11/21/2026". */
const NUMERIC_DATE = /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g;
/** "the 21st". */
const ORDINAL_DAY = /\b(\d{1,2})(?:st|nd|rd|th)\b/gi;
/** Days the check cannot tie to a date without the clock. */
const RELATIVE_DAY = /\b(?:today|tonight|tomorrow|this (?:morning|afternoon|evening)|next week)\b/i;
const MONTH_INDEX: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const DAY_WORD = '(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)';
const DAY_RANGE = new RegExp(String.raw`\b${DAY_WORD}\s*(?:-|–|to|through|thru)\s*${DAY_WORD}\b`, 'gi');
const dayIndex = (word: string) => DAY_INDEX[word.slice(0, 3).toLowerCase()]!;

const digits = (s: string) => s.replace(/\D/g, '');
const plain = (s: string) => Number(s.replace(/,/g, ''));

/** Minutes after midnight of one TIME match, or null when it is not a clock time. */
function minutesOf(m: RegExpMatchArray): number | null {
  if (m[1] !== undefined) {
    const h = Number(m[1]);
    const min = m[2] === undefined ? 0 : Number(m[2]);
    if (h < 1 || h > 12 || min > 59) return null;
    const pm = m[3]!.toLowerCase() === 'p';
    return ((h % 12) + (pm ? 12 : 0)) * 60 + min;
  }
  const h = Number(m[4]);
  const min = Number(m[5]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

interface FoundTime {
  index: number;
  length: number;
  minutes: number;
  day: number | null;
}

/** Every clock time in a text, with the weekday named within 40 characters before it. */
export function timesIn(text: string): FoundTime[] {
  const out: FoundTime[] = [];
  for (const m of text.matchAll(TIME)) {
    const minutes = minutesOf(m);
    if (minutes === null) continue;
    const before = text.slice(Math.max(0, m.index! - 40), m.index!);
    const days = [...before.matchAll(WEEKDAY)];
    const last = days.at(-1);
    out.push({ index: m.index!, length: m[0].length, minutes, day: last ? DAY_INDEX[last[1]!.slice(0, 3).toLowerCase()]! : null });
  }
  return out;
}

/** Blanks the given spans so later scans do not see them (same length keeps the indexes). */
function blank(text: string, spans: { index: number; length: number }[]): string {
  let out = text;
  for (const s of spans) out = out.slice(0, s.index) + ' '.repeat(s.length) + out.slice(s.index + s.length);
  return out;
}

/** True when text names the given person's name (case-insensitive, as whole words). Blank names never match. */
export function namesPerson(text: string, name: string): boolean {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  return new RegExp(String.raw`(?<![\p{L}\p{N}])` + escaped + String.raw`(?![\p{L}\p{N}])`, 'iu').test(text);
}

/** A claim of other stock ("we have", "similar", "in stock"): a sold follow-up with nothing to offer makes none. */
const SIMILAR_CLAIM = /\b(?:similar|we (?:also |do )?have|in stock|available|on (?:the|our) lot|alternatives?)\b/i;

/** What a sold follow-up may name: the sold vehicle, the in-stock vehicles it offers, the dealership's fields. */
export interface SoldFollowUpContext {
  soldTitle: string;
  offered: { title: string; priceCents: number }[];
  fieldValues: string[];
  /** The buyer of record: never named to another buyer. */
  buyerName: string;
}

/**
 * Checks for a sold follow-up (task sold-1-mark-sold-cloud): not empty, within the reply limit, no braces; every
 * amount is the price of an offered vehicle; every other number is in the sold or offered titles or the fields; no
 * credit or booking claim; with nothing offered, no claim of similar or available stock; never the buyer of record's name.
 */
export function checkSoldFollowUp(text: string, ctx: SoldFollowUpContext): CheckResult[] {
  const results: CheckResult[] = [];
  const pass = (name: CheckName) => results.push({ name, pass: true });
  const failed = (name: CheckName, detail: string) => results.push({ name, pass: false, detail });
  if (text.trim() === '') failed('EMPTY', 'The draft is empty.');
  else pass('EMPTY');
  if (text.length > REPLY_LIMITS.maxDraftChars) failed('TOO_LONG', `The draft is ${text.length} characters; the limit is ${REPLY_LIMITS.maxDraftChars}.`);
  else pass('TOO_LONG');
  if (text.includes('{{') || text.includes('}}')) failed('PLACEHOLDER_LEFT', 'The draft holds placeholder braces ({{ or }}).');
  else pass('PLACEHOLDER_LEFT');

  const prices = new Set(ctx.offered.map((o) => o.priceCents));
  const money = [...text.matchAll(MONEY)];
  const wrong = money.find((m) => {
    const raw = m[1] ?? m[3] ?? m[4]!;
    const k = m[2] !== undefined || m[4] !== undefined;
    return !prices.has(Math.round(plain(raw) * (k ? 1000 : 1) * 100));
  });
  if (wrong) failed('WRONG_PRICE', `The draft names ${wrong[0].trim()}, which is not the price of a vehicle it offers.`);
  else pass('WRONG_PRICE');
  const scan = blank(text, money.map((m) => ({ index: m.index!, length: m[0].length })));
  const facts = [ctx.soldTitle, ...ctx.offered.map((o) => o.title), ...ctx.fieldValues];
  const allowed = new Set(facts.flatMap((s) => [...s.matchAll(NUMBER)].map((m) => plain(m[0]))));
  const stray = [...scan.matchAll(NUMBER)].find((m) => !allowed.has(plain(m[0])))?.[0];
  if (stray !== undefined) failed('UNGROUNDED_NUMBER', `The draft names ${stray}, which is not in the vehicles it names or the fields.`);
  else pass('UNGROUNDED_NUMBER');
  if (CREDIT.test(text)) failed('CREDIT_CLAIM', 'The draft promises credit approval, financing terms or a rate.');
  else pass('CREDIT_CLAIM');
  if (claimsBooking(text)) failed('BOOKING_CLAIM_WITHOUT_BOOKING', 'The draft says a visit is booked, but nothing was booked.');
  else pass('BOOKING_CLAIM_WITHOUT_BOOKING');
  if (ctx.offered.length === 0 && SIMILAR_CLAIM.test(text)) failed('SIMILAR_CLAIM_WITHOUT_STOCK', 'The draft offers similar vehicles, but none is in stock.');
  else pass('SIMILAR_CLAIM_WITHOUT_STOCK');
  if (namesPerson(text, ctx.buyerName)) failed('NAMES_OTHER_BUYER', 'The draft names the buyer of the sold vehicle.');
  else pass('NAMES_OTHER_BUYER');
  return results;
}


/**
 * The weekdays the hours text names as open ("Mon-Sat", "Monday to Friday", "Sat"; "Sun closed" is left out), or null
 * when no text names a day, so any day counts. It does not tie an hour to a day: "Mon-Fri 9am, Sat 10am" lets Friday 10am
 * through.
 */
export function openDays(texts: string[]): Set<number> | null {
  const days = new Set<number>();
  let named = false;
  for (const text of texts) {
    const ranges = [...text.matchAll(DAY_RANGE)];
    for (const m of ranges) {
      named = true;
      const from = dayIndex(m[1]!);
      const to = dayIndex(m[2]!);
      for (let d = from; ; d = (d + 1) % 7) {
        days.add(d);
        if (d === to) break;
      }
    }
    const rest = blank(text, ranges.map((m) => ({ index: m.index!, length: m[0].length })));
    for (const m of rest.matchAll(WEEKDAY)) {
      named = true;
      const before = rest.slice(Math.max(0, m.index! - 12), m.index!);
      const after = rest.slice(m.index! + m[0].length, m.index! + m[0].length + 12);
      if (/closed\s*(?:on\s*)?$/i.test(before) || /^\s*:?\s*closed\b/i.test(after)) continue;
      days.add(dayIndex(m[1]!));
    }
  }
  return named ? days : null;
}

/** The texts whose numbers and times count as on file. */
/** The values of the dealership fields, in a fixed order. */
function fieldTexts(ctx: CheckContext): string[] {
  return orderedFields(ctx.grounding.fields ?? {}).map(([, value]) => value);
}

/** The listing as Facebook shows it, when the draft has no vehicle of ours (ai-8). */
const listedOf = (ctx: CheckContext): ListedVehicle | null => (ctx.grounding.vehicle ? null : ctx.grounding.listed ?? null);

function sources(ctx: CheckContext): { facts: string[]; slotTexts: string[]; hoursTexts: string[] } {
  const v = ctx.grounding.vehicle;
  const facts: string[] = [];
  if (v) {
    facts.push(v.title, String(v.year), v.make, v.model, v.trim, v.stockNumber, v.listingUrl ?? '', v.exteriorColor ?? '', v.interiorColor ?? '');
    if (Number.isInteger(v.priceCents) && v.priceCents > 0) facts.push(String(v.priceCents / 100));
    if (v.mileage !== null && Number.isInteger(v.mileage)) facts.push(String(v.mileage));
  }
  // The salesperson's own Facebook listing (ai-8, review drafts): its title and listed price count as on file for
  // this draft only, and only when no vehicle of ours is linked.
  const listed = listedOf(ctx);
  if (listed) {
    facts.push(listed.title);
    const price = listedPriceCents(listed);
    if (price !== null) facts.push(String(price / 100));
  }
  // Visit times inside the opening hours (no calendar connected) may be named like free times; they are never booked.
  const slotTexts = [...ctx.grounding.slots.map((s) => s.display), ...(ctx.grounding.visitTimes ?? []).map((v) => v.display)];
  // The dealership's own fields (ai-7, D52) count as on file like its instructions: their numbers, phone numbers,
  // addresses and hours. The stored hours stay first (openDays reads only them).
  const hoursTexts = [ctx.grounding.hours ?? '', ctx.instructions, ctx.grounding.timezone, ...fieldTexts(ctx)];
  return { facts, slotTexts, hoursTexts };
}

/** The weekday, month, day and minutes after midnight of a slot start in the dealership's time zone, or null. */
function wallClock(start: string, timezone: string): { day: number; month: number; date: number; minutes: number } | null {
  const ms = Date.parse(start);
  if (!Number.isFinite(ms)) return null;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
        .formatToParts(new Date(ms))
        .map((p) => [p.type, p.value]),
    );
    const day = DAY_INDEX[String(parts['weekday']).slice(0, 3).toLowerCase()];
    const [month, date, hour, minute] = [parts['month'], parts['day'], parts['hour'], parts['minute']].map(Number);
    if (day === undefined || ![month, date, hour, minute].every((n) => Number.isInteger(n))) return null;
    return { day, month: month!, date: date!, minutes: (hour! % 24) * 60 + minute! };
  } catch {
    return null;
  }
}

/**
 * When the runtime books, the reply confirms that booking, so every day, date and clock time it names must be the
 * booked slot's (read from the slot's start in the dealership's time zone, not from model text). An hour on file that
 * is no other free time ("we're open until 7pm") and a weekday range of the opening hours ("Mon-Sat") may stand beside
 * it. A day the check cannot tie to a date ("tomorrow") fails, and so does every day, date or time when the booked
 * start cannot be read. Returns the offending text, or null.
 */
function wrongBookedTime(scan: string, ctx: CheckContext, hourMinutes: Set<number>): string | null {
  const slot = ctx.grounding.slots.find((s) => s.start === ctx.bookSlotStart);
  const at = slot ? wallClock(slot.start, ctx.grounding.timezone) : null;
  const otherMinutes = new Set(
    ctx.grounding.slots
      .filter((s) => s !== slot)
      .flatMap((s) => [wallClock(s.start, ctx.grounding.timezone)?.minutes, ...timesIn(s.display).map((t) => t.minutes)])
      .filter((m): m is number => m !== undefined && m !== at?.minutes),
  );
  const relative = RELATIVE_DAY.exec(scan);
  if (relative) return relative[0];
  for (const t of timesIn(scan)) {
    const sameDay = t.day === null || t.day === at?.day;
    const isBooked = at !== null && t.minutes === at.minutes && sameDay;
    const isOpenHour = at !== null && hourMinutes.has(t.minutes) && !otherMinutes.has(t.minutes) && sameDay;
    if (!isBooked && !isOpenHour) return scan.slice(t.index, t.index + t.length).trim();
  }
  const ranges = [...scan.matchAll(DAY_RANGE)].map((m) => ({ index: m.index!, length: m[0].length }));
  for (const m of blank(scan, ranges).matchAll(WEEKDAY)) if (at === null || dayIndex(m[1]!) !== at.day) return m[0];
  const dated: [RegExpMatchArray, number | null, number][] = [
    ...[...scan.matchAll(MONTH_DAY)].map((m): [RegExpMatchArray, number | null, number] => [m, MONTH_INDEX[m[1]!.slice(0, 3).toLowerCase()]!, Number(m[2])]),
    ...[...scan.matchAll(NUMERIC_DATE)].map((m): [RegExpMatchArray, number | null, number] => [m, Number(m[1]), Number(m[2])]),
    ...[...scan.matchAll(ORDINAL_DAY)].map((m): [RegExpMatchArray, number | null, number] => [m, null, Number(m[1])]),
  ];
  for (const [m, month, date] of dated) if (at === null || date !== at.date || (month !== null && month !== at.month)) return m[0].trim();
  return null;
}

// ---- the checks ----

export function checkDraft(text: string, ctx: CheckContext): CheckResult[] {
  const results: CheckResult[] = [];
  const pass = (name: CheckName) => results.push({ name, pass: true });
  const failed = (name: CheckName, detail: string) => results.push({ name, pass: false, detail });
  const limit = Math.min(ctx.maxDraftChars, REPLY_LIMITS.maxDraftChars);
  const v = ctx.grounding.vehicle;
  const { facts, slotTexts, hoursTexts } = sources(ctx);

  if (text.trim() === '') failed('EMPTY', 'The draft is empty.');
  else pass('EMPTY');
  if (text.length > limit) failed('TOO_LONG', `The draft is ${text.length} characters; the limit is ${limit}.`);
  else pass('TOO_LONG');
  // Placeholder syntax never reaches a buyer: an unfilled {{key}} (or a stray brace pair) fails the draft.
  if (text.includes('{{') || text.includes('}}')) failed('PLACEHOLDER_LEFT', 'The draft holds placeholder braces ({{ or }}).');
  else pass('PLACEHOLDER_LEFT');

  // Contact details the buyer gave (or the dealership's own, in its instructions or its fields) may be echoed; nothing
  // else of them.
  const buyerText = ctx.conversation.filter((t) => t.from === 'buyer').map((t) => t.text).join('\n');
  const contactText = [buyerText, ctx.instructions, ...fieldTexts(ctx)].join('\n');
  const knownEmails = new Set([...contactText.matchAll(EMAIL)].map((m) => m[0].toLowerCase()));
  const knownPhones = new Set([...contactText.matchAll(PHONE)].map((m) => digits(m[0])).filter((d) => d.length >= 7));
  let scan = text;
  scan = blank(scan, [...scan.matchAll(EMAIL)].filter((m) => knownEmails.has(m[0].toLowerCase())).map((m) => ({ index: m.index!, length: m[0].length })));
  scan = blank(scan, [...scan.matchAll(PHONE)].filter((m) => knownPhones.has(digits(m[0]))).map((m) => ({ index: m.index!, length: m[0].length })));

  // Money: every amount must be the vehicle's price.
  const priceCents = v ? (Number.isInteger(v.priceCents) && v.priceCents > 0 ? v.priceCents : null) : listedPriceCents(listedOf(ctx));
  const money = [...scan.matchAll(MONEY)];
  const wrong = money.find((m) => {
    const raw = m[1] ?? m[3] ?? m[4]!;
    const k = m[2] !== undefined || m[4] !== undefined;
    const cents = Math.round(plain(raw) * (k ? 1000 : 1) * 100);
    return priceCents === null || cents !== priceCents;
  });
  if (wrong) failed('WRONG_PRICE', priceCents === null ? `The draft names an amount (${wrong[0].trim()}) but no price is on file.` : `The draft names ${wrong[0].trim()}; the price on file is different.`);
  else pass('WRONG_PRICE');
  scan = blank(scan, money.map((m) => ({ index: m.index!, length: m[0].length })));

  const confirmScan = scan;

  // Times: a weekday and time must be a listed free time (or an hour on file); a bare time must be one of either.
  const slotTimes = slotTexts.flatMap(timesIn);
  const hourTimes = hoursTexts.flatMap(timesIn);
  const slotPairs = new Set(slotTimes.filter((t) => t.day !== null).map((t) => `${t.day}:${t.minutes}`));
  const allowedMinutes = new Set([...slotTimes, ...hourTimes].map((t) => t.minutes));
  const hourMinutes = new Set(hourTimes.map((t) => t.minutes));
  const open = openDays(hoursTexts.slice(0, 1));
  const openHour = (t: FoundTime) => hourMinutes.has(t.minutes) && (open === null || open.has(t.day!));
  const draftTimes = timesIn(scan);
  const invented = draftTimes.find((t) => (t.day === null ? !allowedMinutes.has(t.minutes) : !slotPairs.has(`${t.day}:${t.minutes}`) && !openHour(t)));
  if (invented) failed('INVENTED_TIME', `The draft names ${scan.slice(invented.index, invented.index + invented.length).trim()}, which is not a listed free time or an hour on file.`);
  else pass('INVENTED_TIME');
  scan = blank(scan, draftTimes);

  // Approximate mileage ("42k miles") must round to the mileage on file.
  const kDistances = [...scan.matchAll(K_DISTANCE)];
  const allowed = new Set([...facts, ...slotTexts, ...hoursTexts].flatMap((s) => [...s.matchAll(NUMBER)].map((m) => plain(m[0]))));
  const badK = kDistances.find((m) => {
    const n = Math.round(plain(m[1]!) * 1000);
    return !allowed.has(n) && !(v && v.mileage !== null && Number.isInteger(v.mileage) && Math.round(v.mileage / 1000) * 1000 === n);
  });
  scan = blank(scan, kDistances.map((m) => ({ index: m.index!, length: m[0].length })));
  // Every other number must be on file. A buyer's own number is not a fact (it is never repeated as one).
  const stray = badK ? badK[0].trim() : [...scan.matchAll(NUMBER)].find((m) => !allowed.has(plain(m[0])))?.[0];
  if (stray !== undefined) failed('UNGROUNDED_NUMBER', `The draft names ${stray}, which is not in the verified facts, free times or hours.`);
  else pass('UNGROUNDED_NUMBER');

  if (ctx.bookSlotStart !== undefined && !ctx.grounding.slots.some((s) => s.start === ctx.bookSlotStart)) failed('INVENTED_SLOT', 'The model asked to book a time that was not offered.');
  else pass('INVENTED_SLOT');

  if (CREDIT.test(text)) failed('CREDIT_CLAIM', 'The draft promises credit approval, financing terms or a rate.');
  else pass('CREDIT_CLAIM');

  const claimsAvailable = claimsAvailability(text);
  if (v?.status === 'SOLD' && claimsAvailable) failed('SOLD_VEHICLE_AVAILABLE', 'The draft says a sold vehicle is available.');
  else pass('SOLD_VEHICLE_AVAILABLE');
  // A listing not checked against inventory may be named, never said to be available (ai-8).
  if (listedOf(ctx) && claimsAvailable) failed('UNVERIFIED_LISTING_CLAIM', 'The draft says a vehicle not checked against inventory is available.');
  else pass('UNVERIFIED_LISTING_CLAIM');

  // "See you then" counts only with a calendar: without one, an agreed visit time is never booked (rule 7).
  const claims = claimsBooking(text) || (ctx.grounding.slots.length > 0 && (SEE_YOU.test(text) || SPANISH_SEE_YOU.test(text)));
  if (!ctx.booked && ctx.standing === undefined && claims) failed('BOOKING_CLAIM_WITHOUT_BOOKING', 'The draft says a visit is booked, but nothing was booked.');
  else pass('BOOKING_CLAIM_WITHOUT_BOOKING');

  // A standing visit is spoken of at its own time; "see you tomorrow" is left alone, as the check has no clock.
  const spokenOf = ctx.standing !== undefined && claims;
  const wrongTime = ctx.booked
    ? wrongBookedTime(confirmScan, ctx, hourMinutes)
    : spokenOf
      ? wrongBookedTime(confirmScan.replace(new RegExp(RELATIVE_DAY, 'gi'), ' '), { ...ctx, bookSlotStart: ctx.standing! }, hourMinutes)
      : null;
  if (wrongTime !== null) failed('WRONG_BOOKED_TIME', `The draft confirms the booking but names ${wrongTime}, which is not the booked time.`);
  else pass('WRONG_BOOKED_TIME');

  return results;
}

/**
 * Whether a buyer message names this free time: its weekday and its clock time ("Friday at 9", "fri 9:00am"), or its
 * display text. A bare "9" without am/pm is not a time here, so "Friday at 9" needs "9am" or "9:00".
 */
export function namesSlot(text: string, slot: { display: string }): boolean {
  if (text.toLowerCase().includes(slot.display.toLowerCase())) return true;
  const [slotTime] = timesIn(slot.display);
  if (!slotTime || slotTime.day === null) return false;
  return daysIn(text).has(slotTime.day) && timesIn(text).some((t) => t.minutes === slotTime.minutes);
}

/** Whether a message names a weekday (English or Spanish) and a clock time that is not an opening hour on file: an offer. */
export function namesDayAndTime(text: string, hours: string | null): boolean {
  const opening = new Set(timesIn(hours ?? '').map((t) => t.minutes));
  return daysIn(text).size > 0 && timesIn(text).some((t) => !opening.has(t.minutes));
}

// ---- which time a message means (#406) ----

const HALF_DAY = 12 * 60;
const NEXT_WEEK = /\bnext\s+(?:week|mon|tue|wed|thu|fri|sat|sun)|pr[oó]xim[oa]|que viene/i;
const TOMORROW_SHORT = /\b(?:tmrw?|tmw|2morrow)\b/i;
/** Spanish "hoy" and "mañana"; "la mañana", or beside a weekday "mañana", means the morning. */
const SPANISH_RELATIVE_DAY = /(?<!\p{L}|la\s)(?:hoy|mañana)(?!\p{L})/iu;
/** "10 de diciembre". */
const SPANISH_DATE = /\b(\d{1,2})\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|sep?tiembre|octubre|noviembre|diciembre)/gi;
const SPANISH_DAYS: [RegExp, number][] = ['domingo', 'lunes', 'martes', 'mi[eé]rcoles', 'jueves', 'viernes', 's[aá]bado'].map((d, i) => [new RegExp(String.raw`(?<!\p{L})${d}(?!\p{L})`, 'iu'), i]);
/** The weekdays a message names, in English or Spanish. */
const daysIn = (text: string) => new Set([...[...text.matchAll(WEEKDAY)].map((m) => dayIndex(m[1]!)), ...SPANISH_DAYS.filter(([re]) => re.test(text)).map(([, day]) => day)]);
/** Before a time, it makes the time a limit, not a choice. */
const LIMIT_BEFORE = /\b(?:after|before|until|till?|by|from|past|since|between)\s+$|(?:despu[eé]s de|antes de|hasta|desde|a partir de|entre)\s+(?:las?\s+)?$/i;
const AMOUNT_BEFORE = /[$#]\s?$/;
/** After a bare number, it is a count or an amount, not an hour. */
/** #408: "put 10 down" and "10 grand" are money. */
const COUNT_AFTER = /^\s*(?:%|k\b|of\b|(?:down|grand|thousand|hundred)\b|(?:more\s+)?(?:miles?|mi|hours?|hrs?|min(?:ute)?s?|days?|weeks?|months?|years?|people|person|adults?|kids?|cars?|owners?|doors?|seats?|dollars|bucks)\b)/i;

const DATES = [MONTH_DAY, NUMERIC_DATE, ORDINAL_DAY, SPANISH_DATE];
/** A day the check cannot tie to a date: "tomorrow", "next Thursday". */
const undatedDay = (text: string, days: Set<number>) => RELATIVE_DAY.test(text) || TOMORROW_SHORT.test(text) || NEXT_WEEK.test(text) || (days.size === 0 && SPANISH_RELATIVE_DAY.test(text));

interface SaidTime {
  minutes: number;
  /** False when neither am nor pm was said ("1", "1:00"): either half of the day fits. */
  exact: boolean;
  limit: boolean;
}

/** The times, weekdays and dates a buyer wrote. A bare hour ("at 1") counts only when it is the message's only number. */
function whenIn(text: string): { times: SaidTime[]; days: Set<number>; dates: Set<number> } {
  const spans = (re: RegExp, s: string) => [...s.matchAll(re)].map((m) => ({ index: m.index!, length: m[0].length }));
  const scan = blank(text, [...spans(EMAIL, text), ...spans(PHONE, text)]);
  const dates = new Set<number>([
    ...[...scan.matchAll(MONTH_DAY)].map((m) => Number(m[2])),
    ...[...scan.matchAll(NUMERIC_DATE)].map((m) => Number(m[2])),
    ...[...scan.matchAll(ORDINAL_DAY)].map((m) => Number(m[1])),
    ...[...scan.matchAll(SPANISH_DATE)].map((m) => Number(m[1])),
  ]);
  const undated = blank(scan, DATES.flatMap((re) => spans(re, scan)));
  const limited = (index: number) => LIMIT_BEFORE.test(undated.slice(0, index));
  const times: SaidTime[] = [];
  for (const m of undated.matchAll(TIME)) {
    const minutes = minutesOf(m);
    if (minutes !== null) times.push({ minutes, exact: m[1] !== undefined || Number(m[4]) > 12 || Number(m[4]) === 0, limit: limited(m.index!) });
  }
  if (times.length === 0) {
    const numbers = [...undated.matchAll(NUMBER)];
    const [m] = numbers;
    const hour = numbers.length === 1 ? Number(m![0]) : NaN;
    if (Number.isInteger(hour) && hour >= 1 && hour <= 12 && !AMOUNT_BEFORE.test(undated.slice(0, m!.index)) && !COUNT_AFTER.test(undated.slice(m!.index! + m![0].length))) {
      times.push({ minutes: (hour % 12) * 60, exact: false, limit: limited(m!.index!) });
    }
  }
  return { times, days: daysIn(undated), dates };
}

const sameTime = (said: SaidTime, minutes: number) => (said.exact ? said.minutes === minutes : said.minutes % HALF_DAY === minutes % HALF_DAY);
const datesOf = (s: { display: string }) => [...s.display.matchAll(MONTH_DAY)].map((m) => Number(m[2]));

/**
 * The one free time a buyer's message picks, or null. With a weekday, its time is looked up among the listed times;
 * without one, among the times the dealership just offered. am/pm may be left out when only one time fits. Two times, a
 * limit ("after 1"), another date, "tomorrow" or "next Thursday" pick nothing.
 */
export function pickedSlot<T extends { display: string }>(text: string, justOffered: T[], listed: T[]): T | null {
  const { times, days, dates } = whenIn(text);
  const [said] = times;
  if (!said || times.length > 1 || said.limit || days.size > 1 || undatedDay(text, days)) return null;
  const fits = (days.size === 1 ? listed : justOffered).filter((s) => {
    const [t] = timesIn(s.display);
    if (!t || t.day === null || !sameTime(said, t.minutes)) return false;
    return (days.size === 0 || days.has(t.day)) && (dates.size === 0 || datesOf(s).some((d) => dates.has(d)));
  });
  return fits.length === 1 ? fits[0]! : null;
}

const PICK_WORDS = new Set(
  (
    "at on the for a an i i'll i'd we we'll can could will would be there come by in do make it that this to see look around please pls plz thanks thank you so much sir ma'am man cool awesome hi hello and my number cell phone is name me us let's lets go with say then time o'clock oclock am pm cst cdt morning afternoon evening " +
    'el la las los al de por para en y yo puedo ir venir estar voy paso llego favor gracias hola mi número numero celular teléfono telefono es mañana tarde'
  ).split(' '),
);

/**
 * The buyer brings a car in ("I can bring it in", "I'll bring the truck"): the same as "I can come" (#550). "Bring" is not
 * one of the words above on purpose: "can I bring it in" without its question mark and "you can bring the car to me" are
 * no pick.
 */
const BRINGS_IT = /\b(?:i|we)(?:'ll| can| will)\s+bring\s+(?:it|(?:the|my|our)\s+(?:car|truck|suv|van|vehicle|trade))\b/gi;

/**
 * Whether a buyer's message is nothing but a pick ("Thursday at 1", "I can come at 10"): besides the time, the buyer's
 * name and contact details, only the words above. Any other word ("busy", "too early") may turn the time down.
 */
export function onlyPicks(text: string): boolean {
  const rest = [BRINGS_IT, EMAIL, /(?:\p{Lu}\p{L}+[\s,.]+){1,3}(?=\(?\+?\d[\d\s().-]{6,}\d)/gu, PHONE, ...DATES, TIME, WEEKDAY, ...SPANISH_DAYS.map(([re]) => re), NUMBER].reduce((t, re) => t.replace(re, ' '), text);
  return [...rest.toLowerCase().matchAll(/[\p{L}']+/gu)].every((m) => PICK_WORDS.has(m[0]));
}

/** Words that may stand beside the number that is sent, besides PICK_WORDS ("you can text me at"). */
const WITH_NUMBER = new Set("text message you i'm im this it's its here full sure best reach nombre completo".split(' '));
/** Never part of a name: the buyer says something else with the number. */
const NO_NAME = /^(?:call\w*|first|might|may|maybe|if|before|after|when|until|only|just|busy|price|offer|cash|trade|wait|stop|spam|wrong|why|how|what|who|where|need|want|have|got|get|know|think|send|pics?|pictures?|info|not?|never|cancel|llam\w+|primero|cuando|si)$/;

/**
 * Whether a buyer's message holds only contact details: the number, an email, the name (the model's reading, or one run of
 * at most three words) and the words above. The caller takes agreeing words out first.
 */
export function onlyContact(text: string, name: string | null): boolean {
  const bare = name ? text.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu'), ' ') : text;
  const rest = [EMAIL, ...DATES, TIME, WEEKDAY, ...SPANISH_DAYS.map(([re]) => re)].reduce((t, re) => t.replace(re, ' '), bare.replace(PHONE, ' 0 '));
  // "Maria de la Cruz" is one run.
  const words = [...rest.toLowerCase().replace(/(?<=\p{L}\s)(?:de\s+l[ao]s?|del?)\s+(?=\p{L})/gu, '').matchAll(/\p{L}[\p{L}'-]*|0/gu)].map((m) => m[0]);
  const other = words.map((w, i) => ({ w, i })).filter(({ w }) => w !== '0' && !PICK_WORDS.has(w) && !WITH_NUMBER.has(w));
  return other.length <= 3 && other.every(({ w, i }, k) => !NO_NAME.test(w) && i === other[0]!.i + k);
}

/** Whether a buyer's message names a day, date or time that is not this free time's. */
export function namesOtherTime(text: string, slot: { display: string }): boolean {
  const { times, days, dates } = whenIn(text);
  const [t] = timesIn(slot.display);
  if (!t || undatedDay(text, days)) return true;
  return (days.size > 0 && (t.day === null || days.size > 1 || !days.has(t.day))) || times.some((s) => s.limit || !sameTime(s, t.minutes)) || (dates.size > 0 && !datesOf(slot).some((d) => dates.has(d)));
}

const CLAUSES = /[,;!?\n]+|\.(?=\s|$)|\b(?:but|so|and|pero)\b/i;
/** Beside another day or time in the same clause, it moves the visit there ("Friday is better", "can we do 4"). */
const PREFERS = /\b(?:better|rather|instead|change|switch|move (?:it|that|this|my|the)|reschedule|(?:how|what) about|(?:can|could) (?:we|i) do|let'?s do|make it|(?<!\b(?:he|she|wife|husband|son|daughter|mom|dad) )works)\b|(?<!\p{L})(?:mejor|cambiar)(?!\p{L})/iu;
/** Leaves the held time without naming another. */
const LEAVES = /\breschedule\b|\b(?:do|come|pick|choose|try|find|make it|prefer|need|want)\s+(?:it\s+|in\s+|on\s+|for\s+)?(?:another|a different)\s+(?:day|time)\b/i;
const CANT = String.raw`\b(?:can'?t|cannot|won'?t|unable to|not able to|don'?t think (?:i|we) can)\s+(?:be able to\s+)?`;
/** "I can't make it", "can't do Thursday"; not "can't wait", "can't talk". */
const CANNOT = new RegExp(String.raw`${CANT}(?:make (?:it|that)|do (?:it|that|this|the|\d|mon|tue|wed|thu|fri|sat|sun)|come|be there|get there)`, 'i');
/** "I can't make it Thursday", "I won't be there anymore": nothing else follows, so the held time itself is called off. */
const CALLS_OFF = new RegExp(
  String.raw`${CANT}(?:make (?:it|that)|come|be there|get there|do(?=\s+(?:mon|tue|wed|thu|fri|sat|sun|\d)))(?:\s+(?:in|out|there|now|anymore|any more|after all|on|at|this|then|sorry|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|\d{1,2}(?::\d{2})?(?:\s?[ap]\.?m\.?)?|the \d{1,2}(?:st|nd|rd|th)))*\s*$`,
  'i',
);
/** Right before "can't": the buyer speaks of themselves ("my wife can't make it" is none of these). */
const SELF_BEFORE = /\b(?:i|we)(?:'m|'re| am| are)?\s+(?:(?:really|just|probably|definitely|actually|unfortunately|still|also)\s+)*$/i;
/** Nothing but filler right before "can't" ("Sorry, can't make it Thursday"): the sentence so far says who. */
const NOBODY_BEFORE = /^\s*(?:(?:sorry|so|hey|hi|hello|oh|no|ok|okay|thanks?|thank you|actually|unfortunately|but)\b\s*)*$/i;
/**
 * The last person the sentence names is someone else ("My wife is busy and can't come"; not "I'm sick and can't come").
 * A noun needs "my", "his", "her" or "our" before it (#408): "Sorry buddy, can't make it" speaks to the dealership.
 */
const OTHER_LAST = /\b(?:he|she|they|(?:my|his|her|our)\s+(?:\w+\s+)?(?:wife|husband|son|daughter|mom|mother|dad|father|brother|sister|cousin|uncle|aunt|nephew|niece|buddy|roommate|friend|girlfriend|boyfriend|partner|fianc[eé]e?|kids?|family))\b(?!.*\b(?:i|we|im)\b)/i;
/** "I'll call you if I can't make it": not called off. */
const IN_CASE = /\b(?:if|in case|unless)\b/i;
const REFUSES = /\b(?:no|not|can'?t|cannot|won'?t|don'?t|doesn'?t|isn'?t|change|switch|move|instead)\b/i;
/** A bare number is an hour here only beside one of these: "the 4 runner" is none. */
const HOUR_CUE = /(?:\b(?:at|around|about|do|to|it|say|until|till|after|before)|@)\s*\d|\b\d{1,2}\s+(?:works|is|would|instead|o'?clock)\b/i;

/** Whether a buyer with this time held moves to another day or time. Other numbers and days in the message do not count. */
export function movesFrom(text: string, slot: { display: string }): boolean {
  const [t] = timesIn(slot.display);
  if (!t) return false;
  if (LEAVES.test(text)) return true;
  const sentences = text.replace(EMAIL, ' ').replace(PHONE, ' ').split(/[!?\n]+|\.(?=\s|$)/);
  const parts = sentences.flatMap((s) => s.split(CLAUSES).map((c, i, all) => ({ c, lead: all.slice(0, i).join(' ') })));
  const clauses = parts.map(({ c, lead }) => {
    const before = c.slice(0, Math.max(0, c.search(CANNOT)));
    const cannot = CANNOT.test(c) && !IN_CASE.test(`${lead} ${before}`) && (SELF_BEFORE.test(before) || (NOBODY_BEFORE.test(before) && !OTHER_LAST.test(lead)));
    const { times, days, dates } = whenIn(c);
    const hours = times.filter((s) => s.exact || HOUR_CUE.test(c));
    const later = hours.some((s) => !sameTime(s, t.minutes));
    const other = undatedDay(c, days) || [...days].some((d) => d !== t.day) || (dates.size > 0 && !datesOf(slot).some((d) => dates.has(d))) || later;
    const held = !other && (days.size > 0 || hours.length > 0);
    return { c, cannot, other: other || (hours.some((s) => s.limit) && /\b(?:better|rather|instead)\b/i.test(c)), held, until: later && hours.some((s) => s.limit) };
  });
  // The held time said again ("I can't come today, Thursday at 1 is good") keeps it.
  if (clauses.some((x) => x.held && !x.other && !REFUSES.test(x.c))) return false;
  if (clauses.some((x) => x.other && PREFERS.test(x.c) && !CANNOT.test(x.c))) return true;
  if (clauses.some((x) => x.cannot && !x.other && CALLS_OFF.test(x.c))) return true;
  return clauses.some((x) => x.cannot && (x.until || (!x.other && clauses.some((y) => y.other))));
}

/** The part of a dealership message that names this listed time: its sentence, or the whole message. */
const partNaming = (text: string, slot: { display: string }) => sentencesOf(text).find((s) => namesSlot(s, slot)) ?? text;

/**
 * Whether the question a time stands in only asks for the buyer's name or number: "What is your cell number so I can hold
 * Thursday at 1:00 PM?", "Thursday at 1:00 PM works, what is your full name?". The time itself is then no question.
 */
function asksOnlyForContact(before: string, after: string): boolean {
  const asks = (s: string) => asksForNumber(s) || asksForName(s);
  if (/\b(?:would|do|does|did|will|should|want|like)\s+(?:you|me|it|that|this|we|i|mon|tue|wed|thu|fri|sat|sun)/i.test(before)) return false;
  return (asks(before) && /\b(?:so (?:that )?(?:i|we) can|to (?:hold|get|put|lock|book)|for)\b/i.test(before)) || (asks(after) && !/\b(?:can|could|is|are)\b/i.test(before));
}

/**
 * The one listed time a dealership message states as a fact: no other listed time, not a question, no "if it works" and no
 * opening hours ("We open Thursday at 9:00 AM").
 */
export function statedSlot<T extends { display: string }>(message: string, listed: T[]): T | null {
  const text = message.replace(/\bwe\s+(?:open|close)\b(?:(?!,?\s+(?:and|but|so)\b)[^.!?\n])*/gi, ' ');
  const named = listed.filter((s) => namesSlot(text, s));
  if (named.length !== 1 || leftOpen(partNaming(text, named[0]!))) return null;
  const last = timesIn(text).at(-1);
  if (!last) return named[0]!;
  const at = last.index + last.length;
  // The period of "1:00 PM. What is your name?" was read as part of the time; a new sentence after it ends this one.
  if (text[at - 1] === '.' && /^\s*(?:$|\n|[\p{Lu}¿¡])/u.test(text.slice(at))) return named[0]!;
  const end = /[.!?\n]/.exec(text.slice(at));
  if (end?.[0] !== '?') return named[0]!;
  const before = text.slice(0, last.index).split(/[.!?\n]/).at(-1)!;
  return asksOnlyForContact(before, text.slice(at, at + end.index)) ? named[0]! : null;
}

const ASKS_BACK = new RegExp(
  [
    String.raw`\b(?:does|do|would|will|did|is|are|can|could)\s+(?:that|it|this|those|these|either|one)\b[^.!?\n]*\b(?:works?|ok(?:ay)?|good|fine|right|correct|suits?|better)\b[^.!?\n]*\?`,
    String.raw`\b(?:did|do)\s+you\s+(?:mean|want\s+(?:that|this|it|the|me|to\s+(?:come|book|do)))\b[^.!?\n]*\?`,
    String.raw`\b(?:can|could|will|would|are)\s+you\s+(?:still\s+|be\s+|able\s+to\s+|like\s+to\s+)*(?:(?:come|coming)(?!\s+(?:with|alone|by\s+yourself))|make\s+(?:it|that)|do\s+(?:that|it)|available|free)\b[^.!?\n]*\?`,
    String.raw`\b(?:can|could)\s+(?:we|i)\s+(?:see|expect)\b[^.!?\n]*\?`,
    String.raw`\b(?:sounds?\s+good|works?\s+for\s+you|which\s+(?:one(?=\s*\?|\s+(?:works?|is|would))|time|day|of|works?|is)|what\s+(?:time|day))\b[^.!?\n]*\?`,
    String.raw`\blet\s+(?:me|us)\s+know\s+if\s+(?:that|it|this|one|either)\b[^.!?\n]*\b(?:works?|ok(?:ay)?|good|fine|suits?)\b`,
    String.raw`¿\s*(?:(?:le|te)\s+(?:funciona|sirve|queda)|est[aá]\s+bien|cu[aá]l|qu[eé]\s+(?:d[ií]a|hora)|puedes?\s+venir)`,
  ].join('|'),
  'i',
);
/** Whether a dealership message asks the buyer to confirm a time ("I have Thursday at 1:00 PM listed. Does that work?"). */
export const asksBack = (text: string): boolean => ASKS_BACK.test(text.replace(/[^.!?\n]*\b(?:name|number|cell|phone|nombre|n[uú]mero|celular)\b[^.!?\n]*\?/gi, ' '));
/** Whether a dealership message leaves anything open ("let me know if that works"). */
export const leavesOpen = (text: string): boolean => leftOpen(text) || asksBack(text);

/** The clauses of a buyer's message that name this free time's hour ("10 is too early, 1pm works": the second for 1 PM). */
export function clausesNaming(text: string, slot: { display: string }): string[] {
  const [t] = timesIn(slot.display);
  return t ? text.split(CLAUSES).filter((c) => whenIn(c).times.some((s) => sameTime(s, t.minutes))) : [];
}

/** Whether a dealership message asks for the buyer's number ("your full name and cell number", not "the stock number"). */
export const asksForNumber = (text: string): boolean =>
  /\b(?:your|a|the best|name and)\b[^.!?\n]{0,40}(?<!\b(?:stock|vin|model|serial)\s)\b(?:cell|phone|number)\b|\b(?:su|tu|un)\b[^.!?\n]{0,40}(?:celular|tel[eé]fono|n[uú]mero)/i.test(text);

/** Whether a dealership message asks for the buyer's name. */
export const asksForName = (text: string): boolean => /\b(?:your|full|first|last|what|which)\b[^.!?\n]{0,30}\bname\b|\bwho\s+(?:should|do|am|is this)\b|(?<!\p{L})(?:(?:su|tu)\s+nombre|nombre\s+completo)(?!\p{L})/iu.test(text);

/** Whether a dealership message takes this time as agreed ("Perfect, Thursday at 1:00 PM works", "Great. Thursday at 1:00 PM."). */
export const acceptsTime = (text: string, slot: { display: string }): boolean => {
  const part = partNaming(text, slot);
  return /\b(?:works|perfecto?)\b/i.test(part) || (/^\s*(?:perfecto?|sounds good|great|awesome|got it|listo)\b/i.test(text) && !/\b(?:open|available|free|listed|have|has|left)\b/i.test(part));
};
/** Whether a dealership message only says that this time can be had ("Thursday at 1:00 PM is open"), without "come in" outside a question. */
export const onlyOffers = (text: string, slot: { display: string }): boolean =>
  /\b(?:open|available|free|listed|have|has|left)\b/i.test(partNaming(text, slot)) && !/\b(?:come|coming|stop\s+(?:by|in)|swing\s+by|see\s+you|expect\s+you)\b/i.test(text.replace(/[^.!?\n]*\?/g, ' '));
/** Whether a dealership message turns this time down ("Thursday at 1:00 PM is not open anymore"). */
export const turnsDown = (text: string, slot: { display: string }): boolean =>
  /\b(?:is|was)\s+(?:just\s+)?(?:not|no longer|already|taken|gone|full|closed)\b|\b(?:do not|don['’]?t)\s+have\b(?!\s+to\b)|\b(?:not|no longer)\s+(?:open|available|free|work)|\b(?:isn|wasn|doesn|won|can)['’]?t\s+(?:open|available|free|work|do)\b|\bunfortunately\b|(?<!\p{L})(?:no est[aá]|ya no|ocupad[oa])(?!\p{L})/iu.test(partNaming(text, slot));

/** The first failed check, or null when the draft passed all of them. */
export function firstFailure(results: CheckResult[]): CheckResult | null {
  return results.find((r) => !r.pass) ?? null;
}

// ---- Book and send in REVIEW (#482, D98) ----

/**
 * #482 requirement 1, the positive half: whether a text names the slot in full, in the dealership's time zone: its
 * weekday, its date ("Nov 24", "November 24th" or "11/24") and its clock time. checkDraft's WRONG_BOOKED_TIME is the
 * other half: no other day, date or time may stand beside it.
 */
export function namesWholeSlot(text: string, slotStart: string, timezone: string): boolean {
  const at = wallClock(slotStart, timezone);
  if (!at) return false;
  const day = [...text.matchAll(WEEKDAY)].some((m) => dayIndex(m[1]!) === at.day);
  const time = timesIn(text).some((t) => t.minutes === at.minutes);
  const date =
    [...text.matchAll(MONTH_DAY)].some((m) => MONTH_INDEX[m[1]!.slice(0, 3).toLowerCase()] === at.month && Number(m[2]) === at.date) ||
    [...text.matchAll(NUMERIC_DATE)].some((m) => Number(m[1]) === at.month && Number(m[2]) === at.date);
  return day && time && date;
}

/**
 * The checks of checkDraft that hold a confirmation to its slot (#482 requirement 1), in the order a refusal names them:
 * any other time in a confirmation is first of all not the booked one (WRONG_BOOKED_TIME before INVENTED_TIME).
 */
const BOOKING_TEXT_CHECKS: readonly CheckName[] = ['EMPTY', 'TOO_LONG', 'PLACEHOLDER_LEFT', 'WRONG_BOOKED_TIME', 'INVENTED_SLOT', 'INVENTED_TIME'];

/**
 * The booking checks on a confirmation a person approves (#482 requirement 1), the proposal's slot standing in for the
 * booking: checkDraft's time checks with that slot as the booked one (no other day, date or time; an hour on file may
 * stand beside it), then the slot named in full (SLOT_NOT_NAMED). The person's other words are theirs, as with any Send.
 * Returns the failed check's name, or null.
 */
export function bookingTextFailure(text: string, p: { slot: { start: string; end: string; display: string; slotId: string }; timezone: string; hours: string | null; maxDraftChars: number }): string | null {
  const results = checkDraft(text, {
    grounding: { vehicle: null, timezone: p.timezone, hours: p.hours, slots: [p.slot], contact: { hasPhone: true, hasEmail: false } },
    instructions: '',
    conversation: [],
    booked: true,
    bookSlotStart: p.slot.start,
    maxDraftChars: p.maxDraftChars,
  });
  const failed = BOOKING_TEXT_CHECKS.find((name) => results.some((r) => !r.pass && r.name === name));
  if (failed) return failed;
  return namesWholeSlot(text, p.slot.start, p.timezone) ? null : 'SLOT_NOT_NAMED';
}
