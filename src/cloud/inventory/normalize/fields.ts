import { inferred, missing, observed, type Availability, type Field, type MappedAvailability, type NormalizedPhoto, type VehicleCondition } from '../model.js';
import { cutText, evidenceAt, snippetOf, wellFormed, type Where } from './evidence.js';

/*
 * One normalizer per field. Each takes the raw value as the source published it and where it was read, and returns a
 * Field with provenance and evidence. None of them makes a value up: anything unreadable becomes `missing`, with the
 * raw text as the snippet and the reason as the rule.
 */

export const MAX_DESCRIPTION_LENGTH = 4000;
export const MAX_PHOTOS = 20;
export const MAX_FEATURES = 100;
const MAX_TEXT_LENGTH = 200;
const MAX_FEATURE_LENGTH = 120;
/** Above this, a price is a typo or a placeholder, not a car. */
const MAX_PRICE_DOLLARS = 10_000_000;
const MAX_MILES = 2_000_000;
const KM_TO_MILES = 0.621371;

function textOf(raw: unknown): string {
  if (typeof raw === 'string') return wellFormed(raw.replace(/\s+/g, ' ').trim());
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

/** Year, make, model, trim and similar text: trimmed with whitespace collapsed, otherwise as observed. */
export function normalizeText(raw: unknown, where: Where, maxLength = MAX_TEXT_LENGTH): Field<string> {
  const text = textOf(raw);
  if (text === '') return missing(evidenceAt(where));
  if (text.length > maxLength) return missing(evidenceAt(where, raw, `longer than ${maxLength} characters`));
  return observed(text, evidenceAt(where, raw));
}

export const normalizeColor = (raw: unknown, where: Where): Field<string> => normalizeText(raw, where, 60);

export function normalizeYear(raw: unknown, where: Where, now: Date = new Date()): Field<number> {
  const text = textOf(raw);
  if (text === '') return missing(evidenceAt(where));
  const match = /^(\d{4})(?:$|-\d{2})/.exec(text);
  const year = match ? Number(match[1]) : NaN;
  const latest = now.getUTCFullYear() + 2;
  if (!(year >= 1900 && year <= latest)) return missing(evidenceAt(where, raw, `not a model year between 1900 and ${latest}`));
  return observed(year, evidenceAt(where, raw));
}

export type PriceIssue = 'MISSING_PRICE' | 'CALL_FOR_PRICE' | 'ZERO_PRICE' | 'PRICE_RANGE' | 'UNREADABLE_PRICE' | 'UNSUPPORTED_CURRENCY';

export interface PriceResult {
  /** Whole cents, or null: a price is never guessed. */
  field: Field<number>;
  issue: PriceIssue | null;
}

/** '$24,995', '24995.00' and 24995 are prices; 'Call for price', '$0', ranges and anything unreadable are not. */
export function normalizePrice(raw: unknown, where: Where, currency?: unknown): PriceResult {
  const none = (issue: PriceIssue, rule?: string): PriceResult => ({ field: missing(evidenceAt(where, raw, rule ?? issue)), issue });
  const text = textOf(raw);
  if (text === '') return { field: missing(evidenceAt(where)), issue: 'MISSING_PRICE' };
  if (typeof currency === 'string' && currency.trim() !== '' && currency.trim().toUpperCase() !== 'USD') {
    return none('UNSUPPORTED_CURRENCY', `UNSUPPORTED_CURRENCY: ${snippetOf(currency)}, only US dollars are read`);
  }
  // Not \b: a site's own code for it, "PLEASE_CALL", joins the words with an underscore.
  if (/(?<![a-z])(?:call|contact|ask|inquire|request|tbd)(?![a-z])/i.test(text)) return none('CALL_FOR_PRICE');
  if (/\d\s*(?:-|–|—|\bto\b)\s*(?:US\$|\$)?\s*\d/i.test(text)) return none('PRICE_RANGE');
  let dollars: number;
  if (typeof raw === 'number') {
    dollars = raw;
  } else {
    const bare = text.replace(/^(?:USD|US\$|\$)\s*/i, '').replace(/\s*USD$/i, '');
    if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(bare)) return none('UNREADABLE_PRICE');
    dollars = Number(bare.replace(/,/g, ''));
  }
  if (!Number.isFinite(dollars) || dollars < 0) return none('UNREADABLE_PRICE');
  if (dollars === 0) return none('ZERO_PRICE', 'ZERO_PRICE: a price of 0 is a placeholder, not a price');
  if (dollars > MAX_PRICE_DOLLARS) return none('UNREADABLE_PRICE', `UNREADABLE_PRICE: over $${MAX_PRICE_DOLLARS.toLocaleString('en-US')}`);
  return { field: observed(Math.round(dollars * 100), evidenceAt(where, raw)), issue: null };
}

/** '12,345 mi', 'Miles: 12345' and 12345 are miles. Kilometres are converted by a stated rule (inferred). */
export function normalizeMileage(raw: unknown, where: Where, unitCode?: unknown): Field<number> {
  const text = textOf(raw).toLowerCase();
  if (text === '') return missing(evidenceAt(where));
  const match = /^(?:(?:miles|mileage|odometer)\s*:?\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(mi|miles?|km|kms|kilomet(?:er|re)s?)?\.?$/.exec(text);
  if (!match) return missing(evidenceAt(where, raw, 'not a mileage'));
  const value = Number(match[1]!.replace(/,/g, ''));
  const unit = match[2] ?? '';
  const km = unit.startsWith('k') || (unit === '' && typeof unitCode === 'string' && unitCode.trim().toUpperCase() === 'KMT');
  const miles = Math.round(km ? value * KM_TO_MILES : value);
  if (miles > MAX_MILES) return missing(evidenceAt(where, raw, `over ${MAX_MILES.toLocaleString('en-US')} miles`));
  if (km) return inferred(miles, evidenceAt(where, raw, `kilometres converted to miles (x ${KM_TO_MILES})`));
  return observed(miles, evidenceAt(where, raw));
}

function schemaTerm(raw: unknown): string {
  return textOf(raw)
    .replace(/^https?:\/\/schema\.org\//i, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

export function normalizeCondition(raw: unknown, where: Where): Field<VehicleCondition> {
  const term = schemaTerm(raw);
  if (term === '') return missing(evidenceAt(where));
  let value: VehicleCondition = 'UNKNOWN';
  if (term.includes('certified') || term === 'cpo') value = 'CERTIFIED';
  else if (term === 'new' || term === 'newcondition' || term === 'brandnew') value = 'NEW';
  else if (['used', 'usedcondition', 'preowned', 'secondhand'].includes(term)) value = 'USED';
  return observed(value, evidenceAt(where, raw));
}

const AVAILABILITY: Record<string, Availability> = {
  instock: 'AVAILABLE',
  instoreonly: 'AVAILABLE',
  onlineonly: 'AVAILABLE',
  limitedavailability: 'AVAILABLE',
  available: 'AVAILABLE',
  soldout: 'SOLD',
  outofstock: 'SOLD',
  discontinued: 'SOLD',
  sold: 'SOLD',
  salepending: 'PENDING_SALE',
  pendingsale: 'PENDING_SALE',
  pending: 'PENDING_SALE',
  reserved: 'PENDING_SALE',
  onhold: 'PENDING_SALE',
};

export function normalizeAvailability(raw: unknown, where: Where): Field<Availability> {
  const term = schemaTerm(raw);
  if (term === '') return missing(evidenceAt(where));
  return observed(AVAILABILITY[term] ?? 'UNKNOWN', evidenceAt(where, raw));
}

/** The form a value map compares texts in: trimmed, whitespace collapsed, lower case. */
export function availabilityValueKey(raw: unknown): string {
  return textOf(raw).toLowerCase();
}

/**
 * Availability read through a source's own value map (the website_json config's availabilityValues), instead of the
 * generic words above: only the texts the map names count, compared trimmed and without case; any other text is an
 * observed UNKNOWN, no text at all is missing. A word only one site uses (Dealer.com's "in_transit_at_factory") so
 * stays out of the generic table, and every other source reads availability exactly as before.
 */
export function normalizeAvailabilityByValues(raw: unknown, where: Where, values: Readonly<Record<string, MappedAvailability>>): Field<Availability> {
  const key = availabilityValueKey(raw);
  if (key === '') return missing(evidenceAt(where));
  const hit = Object.entries(values).find(([text]) => availabilityValueKey(text) === key);
  return observed(hit?.[1] ?? 'UNKNOWN', evidenceAt(where, raw));
}

/** A list, or one text split on commas, semicolons, line breaks and bullets; trimmed and de-duplicated. */
export function normalizeFeatures(raw: unknown, where: Where): Field<string[]> {
  const items = Array.isArray(raw) ? raw.map(textOf) : textOf(typeof raw === 'string' ? raw.replace(/[\r\n]+/g, ';') : raw).split(/[,;•|]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items.map((s) => s.trim())) {
    if (item === '' || item.length > MAX_FEATURE_LENGTH || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    out.push(item);
    if (out.length === MAX_FEATURES) break;
  }
  if (out.length === 0) return missing(evidenceAt(where));
  return observed(out, evidenceAt(where, Array.isArray(raw) ? raw.join(', ') : raw));
}

const BLOCK_TAGS = /^(?:p|br|div|li|ul|ol|h[1-6]|tr|td|th|table|section|article|header|footer|blockquote|hr|dd|dt)$/i;
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', reg: '®', trade: '™', copy: '©', deg: '°' };

/** Decodes the HTML character references dealer pages use: named ones above and numeric ones. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/**
 * Markup to plain text: scripts, styles and comments removed, tags stripped, entities decoded, whitespace collapsed and
 * lone surrogates replaced by U+FFFD.
 */
export function htmlToText(html: string): string {
  const text = decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi, (_tag, name: string) => (BLOCK_TAGS.test(name) ? ' ' : '')),
  );
  return wellFormed(text.replace(/\s+/g, ' ').trim());
}

export function normalizeDescription(raw: unknown, where: Where): Field<string> {
  const text = typeof raw === 'string' ? htmlToText(raw) : '';
  if (text === '') return missing(evidenceAt(where));
  if (text.length <= MAX_DESCRIPTION_LENGTH) return observed(text, evidenceAt(where, raw));
  const cut = cutText(text, MAX_DESCRIPTION_LENGTH).trimEnd();
  return observed(cut, evidenceAt(where, raw, `cut to ${MAX_DESCRIPTION_LENGTH} characters`));
}

// "no-image", "noimage", "no_photo", "nopic" count only as their own word: the "no" follows the start or a character
// other than a letter or digit, so "el-camino-photo-1.jpg" and "fiat-uno-photo.jpg" stay photos of the vehicle.
const PLACEHOLDER = /(?<![a-z0-9])no[-_ ]?(?:image|photo|pic)|coming[-_ ]?soon|placeholder|(?:image|photo)s?[-_ ]?(?:not[-_ ]?available|unavailable)|photo[-_ ]?coming/i;
/** The camelCase form, "vehicleNoImage.png": case-sensitive, so "casinoPicture.jpg" is not one. */
const CAMEL_CASE_PLACEHOLDER = /[a-z0-9]No(?:Image|Photo|Pic)/;
const namesPlaceholder = (text: string) => PLACEHOLDER.test(text) || CAMEL_CASE_PLACEHOLDER.test(text);

/** True for an address that names a stand-in picture rather than a photo of the vehicle. */
export function isPlaceholderPhoto(url: string): boolean {
  try {
    const u = new URL(url);
    return namesPlaceholder(decodeURIComponent(u.pathname + u.search));
  } catch {
    return namesPlaceholder(url);
  }
}

/** Absolute http(s) addresses in source order, without fragments, duplicates or placeholders; at most MAX_PHOTOS. */
export function normalizePhotos(raw: readonly unknown[], where: Where): Field<NormalizedPhoto[]> {
  const listed = raw.map(textOf).filter((s) => s !== '');
  if (listed.length === 0) return missing(evidenceAt(where));
  const seen = new Set<string>();
  const photos: NormalizedPhoto[] = [];
  for (const entry of listed) {
    let url: URL;
    try {
      url = new URL(entry, where.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    url.hash = '';
    if (seen.has(url.href) || isPlaceholderPhoto(url.href)) continue;
    seen.add(url.href);
    photos.push({ url: url.href, position: photos.length });
    if (photos.length === MAX_PHOTOS) break;
  }
  const snippet = listed.join(' ');
  if (photos.length === 0) return missing(evidenceAt(where, snippet, 'only placeholder or unusable photo addresses'));
  return observed(photos, evidenceAt(where, snippet));
}
