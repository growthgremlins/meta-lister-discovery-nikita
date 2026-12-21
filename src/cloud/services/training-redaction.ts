import { createHmac } from 'node:crypto';

/*
 * Redaction for the reply training export (#471, owner decision 2026-12-12, "Switch Marketplace Messaging to Human
 * Approval" §5). Every text leaves the database only through redactTrainingText: buyer and salesperson names, phone
 * numbers, emails, links (profile, listing and Messenger links among them), long digit runs (Facebook thread and message
 * ids pasted into a text) and street addresses become a placeholder. The vehicle's year, make, model, trim, price and
 * mileage stay: they are what the reply is about. Facebook ids in the export's own fields are hashed with a per-export
 * salt (hashExternalId), so one export links its rows together and two exports cannot be joined on them.
 *
 * The older scrubContactLike (ghl/contacts.ts) removes only E.164 phones and emails, which is not enough here.
 * Over-redaction is the safe side: a sentence that loses a word still teaches; a leaked phone number cannot be taken back.
 */

const PLACEHOLDER = { link: '[link]', email: '[email]', phone: '[phone]', address: '[address]', number: '[number]', name: '[name]' } as const;

// Links: a scheme or www., then a bare domain with a common ending (a profile, listing or Messenger link pasted without
// its scheme, short links among them). Trailing punctuation stays with the sentence. The live Facebook host is named
// only in src/shared/protocol.ts (the src/ tripwire in test/shared.test-hosts.test.ts), so this comment names none.
const URL_WITH_SCHEME = /\b(?:https?:\/\/|www\.)[^\s<>"']*[^\s<>"'.,;:!?)\]]/gi;
const BARE_DOMAIN = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|me|ly|co|io|us|info|biz|gl|gg|tv|app)\b(?:\/[^\s<>"']*[^\s<>"'.,;:!?)\]])?/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

// Phones: international with a plus (8 to 15 digits), North American in every common spelling, and a local 7-digit
// number written with a separator. A price ($23,995), a year range (2019-2021) or a mileage (42,115) never matches.
const PHONE_INTERNATIONAL = /(?<![\w$])\+\d[\d\s().-]{6,}\d(?!\w)/g;
const PHONE_NANP = /(?<![\w$])(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?!\w)/g;
const PHONE_LOCAL = /(?<![\w$.,-])\d{3}[-.]\d{4}(?![\w,]|[.-]\d)/g;
const LONG_DIGITS = /\d{9,}/g;

// Street addresses: a house number, capitalised street words and a street suffix, then an optional unit and an optional
// ", City, ST 12345". Lower-case addresses are caught for the unambiguous abbreviations only ("1234 main st"), so "20 miles
// down the road" stays.
const SUFFIXES = ['St', 'Street', 'Ave', 'Avenue', 'Av', 'Rd', 'Road', 'Blvd', 'Boulevard', 'Dr', 'Drive', 'Ln', 'Lane', 'Ct', 'Court', 'Way', 'Pl', 'Place', 'Pkwy', 'Parkway', 'Hwy', 'Highway', 'Cir', 'Circle', 'Ter', 'Terrace', 'Trl', 'Fwy', 'Freeway', 'Expy'];
const suffixAlternatives = [...new Set(SUFFIXES.flatMap((s) => [s, s.toUpperCase(), s.toLowerCase()]))].join('|');
const UNIT = String.raw`(?:,?\s*(?:Apt|APT|apt|Apartment|Suite|SUITE|suite|Ste|STE|ste|Unit|UNIT|unit|#)\.?\s*[A-Za-z0-9-]+)?`;
const CITY_STATE_ZIP = String.raw`(?:,\s*[A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,2},?\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?)?`;
const ADDRESS = new RegExp(
  String.raw`(?<![\w$])\d{1,6}[A-Za-z]?\s+(?:[A-Z0-9][A-Za-z0-9'-]*\.?\s+){1,4}(?:${suffixAlternatives})\b\.?${UNIT}${CITY_STATE_ZIP}`,
  'g',
);
const ADDRESS_LOWER = /(?<![\w$])\d{1,6}\s+(?:[a-z]+\s+){1,3}(?:st|street|ave|avenue|rd|blvd|dr|ln|hwy|pkwy)\b\.?/g;
const PO_BOX = /\b[Pp]\.?\s?[Oo]\.?\s*[Bb][Oo][Xx]\s+\d+/g;

// A name a writer gives ("my name is Darnell", "this is Keisha", "call me Dee", "I'm Maria Gonzalez"). The words after
// it must be capitalised, and a few ordinary words are not names ("I'm Interested").
const INTRODUCED = /\b((?:[Mm]y name(?:'s| is)|[Nn]ame's|[Tt]his is|[Cc]all me|I am|I'm|I’m)\s+)([A-Z][a-z'’-]+)(\s+[A-Z][a-z'’-]+)?/g;
const NOT_NAMES = new Set(
  'Interested,Still,Looking,Available,Here,Not,Just,The,A,An,Ready,Good,Fine,Sure,Okay,Ok,It,Is,In,On,At,From,Your,My,Very,Coming,Going,Calling,Wondering,Asking,Also,So,Really,Sorry,Back,Outside,Free,Home,Done,Off,Out,About,Already,Almost,Interested,Selling,Buying,Thinking,Checking,Hoping'.split(','),
);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The single words of the names to remove: each part of each name, two letters or more, never a number. */
function nameTokens(names: readonly (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const name of names) {
    for (const part of String(name ?? '').split(/[\s,.;:()"“”]+/)) {
      const token = part.replace(/^['’-]+|['’-]+$/g, '');
      if (token.length >= 2 && !/^\d+$/.test(token) && /\p{L}/u.test(token)) out.add(token);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * The redacted text. names: the people's names known for this conversation (the buyer's Facebook name, the salesperson's
 * name, the buyer of record of a sold vehicle); each part of each is removed wherever it stands as a whole word.
 */
export function redactTrainingText(text: string, opts: { names: readonly (string | null | undefined)[] }): string {
  let out = text
    .replace(URL_WITH_SCHEME, PLACEHOLDER.link)
    .replace(EMAIL, PLACEHOLDER.email)
    .replace(BARE_DOMAIN, PLACEHOLDER.link)
    .replace(PO_BOX, PLACEHOLDER.address)
    .replace(ADDRESS, PLACEHOLDER.address)
    .replace(ADDRESS_LOWER, PLACEHOLDER.address)
    .replace(PHONE_INTERNATIONAL, (m) => (digitCount(m) >= 8 && digitCount(m) <= 15 ? PLACEHOLDER.phone : m))
    .replace(PHONE_NANP, PLACEHOLDER.phone)
    .replace(PHONE_LOCAL, PLACEHOLDER.phone)
    .replace(LONG_DIGITS, PLACEHOLDER.number)
    .replace(INTRODUCED, (_m, lead: string, first: string, second: string | undefined) => {
      if (NOT_NAMES.has(first)) return `${lead}${first}${second ?? ''}`;
      return `${lead}${PLACEHOLDER.name}${second && !NOT_NAMES.has(second.trim()) ? ` ${PLACEHOLDER.name}` : (second ?? '')}`;
    });
  const tokens = nameTokens(opts.names);
  if (tokens.length > 0) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${tokens.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    out = out.replace(pattern, PLACEHOLDER.name);
  }
  return out;
}

function digitCount(s: string): number {
  return s.replace(/\D/g, '').length;
}

/** A Facebook id (thread, message) as the export shows it: keyed by the export's salt, never the id itself. */
export function hashExternalId(id: string, salt: string): string {
  return `h_${createHmac('sha256', salt).update(id).digest('hex').slice(0, 16)}`;
}

export interface TrainingRedactor {
  /** A Facebook id, hashed with this export's salt; null stays null. */
  id(value: string | null | undefined): string | null;
  /** A text, redacted; null stays null. */
  text(value: string | null | undefined, names: readonly (string | null | undefined)[]): string | null;
}

/** One export's redactor: one salt for every id in it. */
export function createTrainingRedactor(salt: string): TrainingRedactor {
  return {
    id: (value) => (value === null || value === undefined || value === '' ? null : hashExternalId(String(value), salt)),
    text: (value, names) => (value === null || value === undefined ? null : redactTrainingText(String(value), { names })),
  };
}
