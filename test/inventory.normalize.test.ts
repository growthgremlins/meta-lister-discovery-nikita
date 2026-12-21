import { describe, expect, it } from 'vitest';
import {
  cutText,
  isPlaceholderPhoto,
  MAX_DESCRIPTION_LENGTH,
  MAX_PHOTOS,
  MAX_SNIPPET_LENGTH,
  normalizeAvailability,
  normalizeColor,
  normalizeCondition,
  normalizeDescription,
  normalizeFeatures,
  normalizeMileage,
  normalizePhotos,
  normalizePrice,
  normalizeText,
  normalizeVin,
  normalizeYear,
  snippetOf,
  vinCheckDigit,
  vinCheckOf,
} from '../src/cloud/inventory/normalize/index.js';

const at = { url: 'https://www.dealer.test/inventory/x/', locator: 'json-ld[0].x' };

describe('VIN', () => {
  // Known-valid VINs: the 49 CFR 565 worked example and real-format VINs whose check digit was computed by hand.
  it.each([
    ['11111111111111111', '1'],
    ['1M8GDM9AXKP042788', 'X'],
    ['1HGCM82633A004352', '3'],
    ['5YJ3E1EA2KF317000', '2'],
  ])('accepts %s (check digit %s)', (vin, digit) => {
    expect(vinCheckDigit(vin)).toBe(digit);
    const r = normalizeVin(vin, at);
    expect(r).toMatchObject({ checkDigitValid: true, issue: null, field: { value: vin, provenance: 'observed' } });
    expect(r.field.evidence).toEqual({ ...at, snippet: vin });
  });

  it('trims and upper-cases before checking', () => {
    const r = normalizeVin('  1hgcm82633a004352 \n', at);
    expect(r.field).toMatchObject({ value: '1HGCM82633A004352', provenance: 'observed' });
  });

  it('keeps a VIN with a wrong check digit as evidence only, never as the value', () => {
    const r = normalizeVin('1HGCM82693A004352', at);
    expect(r.checkDigitValid).toBe(false);
    expect(r.issue).toBe('INVALID_VIN');
    expect(r.field.value).toBeNull();
    expect(r.field.provenance).toBe('missing');
    expect(r.field.evidence).toMatchObject({ snippet: '1HGCM82693A004352', rule: 'INVALID_VIN: check digit is 9, expected 3' });
  });

  it.each([
    ['1HGCM82633A00435', 'INVALID_VIN: 16 characters, a VIN has 17'],
    ['1HGCM82633A0043521', 'INVALID_VIN: 18 characters, a VIN has 17'],
    ['1HGCM8263IA004352', 'INVALID_VIN: contains I, O or Q'],
    ['1HGCM8263OA004352', 'INVALID_VIN: contains I, O or Q'],
    ['1HGCM8263QA004352', 'INVALID_VIN: contains I, O or Q'],
    ['1HGCM-2633A004352', 'INVALID_VIN: contains a character other than A-Z and 0-9'],
  ])('refuses %s', (vin, rule) => {
    const r = normalizeVin(vin, at);
    expect(r).toMatchObject({ issue: 'INVALID_VIN', checkDigitValid: null, field: { value: null, provenance: 'missing' } });
    expect(r.field.evidence?.rule).toBe(rule);
  });

  it.each([undefined, null, '', '   ', 42])('treats %j as missing', (raw) => {
    const r = normalizeVin(raw, at);
    expect(r).toMatchObject({ issue: 'MISSING_VIN', checkDigitValid: null, field: { value: null, provenance: 'missing' } });
  });

  // The record keeps only the field; sync reads MISSING_VIN or INVALID_VIN back from it.
  it('reads the check result back from the field on the record (vinCheckOf)', () => {
    expect(vinCheckOf(normalizeVin('1HGCM82633A004352', at).field)).toEqual({ checkDigitValid: true, issue: null });
    expect(vinCheckOf(normalizeVin('1HGCM82693A004352', at).field)).toEqual({ checkDigitValid: false, issue: 'INVALID_VIN' });
    expect(vinCheckOf(normalizeVin('1HGCM82633A00435', at).field)).toEqual({ checkDigitValid: null, issue: 'INVALID_VIN' });
    expect(vinCheckOf(normalizeVin(undefined, at).field)).toEqual({ checkDigitValid: null, issue: 'MISSING_VIN' });
  });
});

describe('price', () => {
  it.each([
    ['$24,995', 2_499_500],
    ['24995.00', 2_499_500],
    ['$24,995.50', 2_499_550],
    [' USD 18,400 ', 1_840_000],
    [31_990, 3_199_000],
    [31_990.5, 3_199_050],
  ])('reads %j as %d cents', (raw, cents) => {
    const r = normalizePrice(raw, at);
    expect(r.issue).toBeNull();
    expect(r.field).toMatchObject({ value: cents, provenance: 'observed', evidence: { snippet: String(raw).trim() } });
  });

  it.each([
    ['Call for price', 'CALL_FOR_PRICE'],
    ['CALL FOR PRICING', 'CALL_FOR_PRICE'],
    ['Contact us', 'CALL_FOR_PRICE'],
    ['$0', 'ZERO_PRICE'],
    [0, 'ZERO_PRICE'],
    ['$20,000 - $25,000', 'PRICE_RANGE'],
    ['$20,000 to $25,000', 'PRICE_RANGE'],
    ['-500', 'UNREADABLE_PRICE'],
    ['twenty grand', 'UNREADABLE_PRICE'],
    ['$24.995.00', 'UNREADABLE_PRICE'],
    ['$99,999,999', 'UNREADABLE_PRICE'],
    ['', 'MISSING_PRICE'],
    [undefined, 'MISSING_PRICE'],
  ])('never invents a price for %j (%s)', (raw, issue) => {
    const r = normalizePrice(raw, at);
    expect(r.issue).toBe(issue);
    expect(r.field.value).toBeNull();
    expect(r.field.provenance).toBe('missing');
    // The code travels on the field: its rule starts with it (a missing price has no rule).
    expect(r.field.evidence?.rule?.split(':')[0]).toBe(issue === 'MISSING_PRICE' ? undefined : issue);
  });

  it('refuses a currency other than US dollars', () => {
    expect(normalizePrice('24995', at, 'CAD')).toMatchObject({ issue: 'UNSUPPORTED_CURRENCY', field: { value: null } });
    expect(normalizePrice('24995', at, 'CAD').field.evidence?.rule).toBe('UNSUPPORTED_CURRENCY: CAD, only US dollars are read');
    expect(normalizePrice('24995', at, 'usd').field.value).toBe(2_499_500);
  });
});

describe('mileage', () => {
  it.each([
    ['12,345 mi', 12_345],
    ['Miles: 12345', 12_345],
    ['12345', 12_345],
    [8_210, 8_210],
    ['0 miles', 0],
  ])('reads %j as %d miles', (raw, miles) => {
    expect(normalizeMileage(raw, at)).toMatchObject({ value: miles, provenance: 'observed' });
  });

  it('converts kilometres by a stated rule (inferred)', () => {
    const f = normalizeMileage('10,000 km', at);
    expect(f).toMatchObject({ value: 6214, provenance: 'inferred', evidence: { rule: 'kilometres converted to miles (x 0.621371)' } });
    expect(normalizeMileage(10_000, at, 'KMT')).toMatchObject({ value: 6214, provenance: 'inferred' });
    expect(normalizeMileage(10_000, at, 'SMI')).toMatchObject({ value: 10_000, provenance: 'observed' });
  });

  it.each([undefined, '', 'TBD', '-5 mi', '12,34,5 mi', '9999999'])('is missing for %j', (raw) => {
    expect(normalizeMileage(raw, at)).toMatchObject({ value: null, provenance: 'missing' });
  });
});

describe('year, make, model and trim', () => {
  it('reads a year from a number, a string or a date', () => {
    expect(normalizeYear(2021, at).value).toBe(2021);
    expect(normalizeYear(' 2019 ', at).value).toBe(2019);
    expect(normalizeYear('2018-01-01', at).value).toBe(2018);
    expect(normalizeYear('1899', at)).toMatchObject({ value: null, provenance: 'missing' });
    expect(normalizeYear('next year', at)).toMatchObject({ value: null, provenance: 'missing' });
    expect(normalizeYear(new Date().getUTCFullYear() + 3, at).value).toBeNull();
  });

  it('keeps text as observed, only trimming and collapsing whitespace', () => {
    expect(normalizeText('  Grand   Cherokee\n L ', at)).toMatchObject({ value: 'Grand Cherokee L', provenance: 'observed' });
    expect(normalizeText('F-150', at).value).toBe('F-150');
    expect(normalizeText('   ', at)).toMatchObject({ value: null, provenance: 'missing' });
    expect(normalizeText(null, at)).toMatchObject({ value: null, provenance: 'missing' });
  });
});

describe('condition and availability', () => {
  it.each([
    ['https://schema.org/NewCondition', 'NEW'],
    ['http://schema.org/UsedCondition', 'USED'],
    ['UsedCondition', 'USED'],
    ['Pre-Owned', 'USED'],
    ['used', 'USED'],
    ['Certified Pre-Owned', 'CERTIFIED'],
    ['CPO', 'CERTIFIED'],
    ['new', 'NEW'],
    ['https://schema.org/DamagedCondition', 'UNKNOWN'],
  ])('maps %s to %s', (raw, value) => {
    expect(normalizeCondition(raw, at)).toMatchObject({ value, provenance: 'observed' });
  });

  it('is missing when the source gives no condition', () => {
    expect(normalizeCondition(undefined, at)).toMatchObject({ value: null, provenance: 'missing' });
  });

  it.each([
    ['https://schema.org/InStock', 'AVAILABLE'],
    ['InStoreOnly', 'AVAILABLE'],
    ['https://schema.org/SoldOut', 'SOLD'],
    ['OutOfStock', 'SOLD'],
    ['Sold', 'SOLD'],
    ['Sale Pending', 'PENDING_SALE'],
    ['https://schema.org/PreOrder', 'UNKNOWN'],
  ])('maps availability %s to %s', (raw, value) => {
    expect(normalizeAvailability(raw, at)).toMatchObject({ value, provenance: 'observed' });
  });
});

describe('colours, features and description', () => {
  it('reads colours as observed text', () => {
    expect(normalizeColor(' Midnight  Black Metallic ', at)).toMatchObject({ value: 'Midnight Black Metallic', provenance: 'observed' });
    expect(normalizeColor('', at).provenance).toBe('missing');
  });

  it('splits, trims and de-duplicates features', () => {
    expect(normalizeFeatures('Heated Seats, Backup Camera; heated seats\n• Apple CarPlay', at).value).toEqual(['Heated Seats', 'Backup Camera', 'Apple CarPlay']);
    expect(normalizeFeatures(['Sunroof', ' Sunroof ', '', 'Tow Package'], at).value).toEqual(['Sunroof', 'Tow Package']);
    expect(normalizeFeatures([], at).provenance).toBe('missing');
  });

  it('strips tags and entities, collapses whitespace and caps the length', () => {
    const f = normalizeDescription('<p>One owner &amp; <b>clean</b>\n\n history.</p><script>alert(1)</script><br>Call&nbsp;today!', at);
    expect(f).toMatchObject({ value: 'One owner & clean history. Call today!', provenance: 'observed' });
    const long = normalizeDescription('word '.repeat(2000), at);
    expect(long.value!.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH);
    expect(long.evidence?.rule).toBe(`cut to ${MAX_DESCRIPTION_LENGTH} characters`);
    expect(normalizeDescription('<p> </p>', at).provenance).toBe('missing');
  });

  it('keeps every snippet within 200 characters', () => {
    expect(MAX_SNIPPET_LENGTH).toBe(200);
    expect(snippetOf('x'.repeat(500)).length).toBe(200);
    expect(normalizeDescription('long '.repeat(500), at).evidence!.snippet!.length).toBeLessThanOrEqual(200);
  });
});

describe('cutting text at a limit', () => {
  const emoji = '\u{1F600}';
  const isWellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

  it('never leaves half of a surrogate pair at the cut', () => {
    expect(snippetOf('a'.repeat(199) + emoji + 'tail')).toBe('a'.repeat(199));
    expect(snippetOf('a'.repeat(198) + emoji + 'tail')).toBe('a'.repeat(198) + emoji);
    const d = normalizeDescription('a'.repeat(MAX_DESCRIPTION_LENGTH - 1) + emoji + 'b'.repeat(10), at);
    expect(d.value).toBe('a'.repeat(MAX_DESCRIPTION_LENGTH - 1));
    expect(d.evidence?.rule).toBe(`cut to ${MAX_DESCRIPTION_LENGTH} characters`);
    expect(isWellFormed(d.evidence!.snippet!)).toBe(true);
    expect(cutText('ab' + emoji, 3)).toBe('ab');
    expect(cutText('ab' + emoji, 4)).toBe('ab' + emoji);
    expect(cutText('abc', 5)).toBe('abc');
  });

  it('replaces a lone surrogate (a JSON-LD "\\ud83d" escape) so values, snippets and rules are well-formed', () => {
    const lone = JSON.parse('"Heated seats \\ud83d and more"') as string;
    expect(isWellFormed(lone)).toBe(false);
    expect(snippetOf(lone)).toBe('Heated seats \uFFFD and more');
    expect(normalizeText(lone, at)).toMatchObject({ value: 'Heated seats \uFFFD and more', evidence: { snippet: 'Heated seats \uFFFD and more' } });
    expect(normalizeDescription(`<p>${lone}</p>`, at).value).toBe('Heated seats \uFFFD and more');
    expect(normalizeFeatures([lone, 'Sunroof'], at).value).toEqual(['Heated seats \uFFFD and more', 'Sunroof']);
    expect(normalizeText(JSON.parse('"\\udc00 trailing"'), at).value).toBe('\uFFFD trailing');
    const rule = normalizePrice('24995', at, JSON.parse('"\\ud83d"')).field.evidence!.rule!;
    expect(rule.startsWith('UNSUPPORTED_CURRENCY')).toBe(true);
    expect(isWellFormed(rule)).toBe(true);
  });
});

describe('photos', () => {
  const page = 'https://www.dealer.test/inventory/used-2020-car/';

  it('absolutizes, de-duplicates, drops placeholders and keeps the source order', () => {
    const f = normalizePhotos(
      ['/photos/a.jpg', 'https://cdn.dealer.test/b.jpg#zoom', '//cdn.dealer.test/c.jpg', 'photos/a.jpg', '/img/no-image.png', '/img/coming_soon.jpg', 'https://cdn.dealer.test/b.jpg', 'javascript:alert(1)', ''],
      { ...at, url: page },
    );
    expect(f.provenance).toBe('observed');
    expect(f.value).toEqual([
      { url: 'https://www.dealer.test/photos/a.jpg', position: 0 },
      { url: 'https://cdn.dealer.test/b.jpg', position: 1 },
      { url: 'https://cdn.dealer.test/c.jpg', position: 2 },
      { url: 'https://www.dealer.test/inventory/used-2020-car/photos/a.jpg', position: 3 },
    ]);
  });

  it(`keeps at most ${MAX_PHOTOS}`, () => {
    const f = normalizePhotos(Array.from({ length: 30 }, (_, i) => `/p/${i}.jpg`), { ...at, url: page });
    expect(f.value).toHaveLength(MAX_PHOTOS);
    expect(f.value![19]).toEqual({ url: 'https://www.dealer.test/p/19.jpg', position: 19 });
  });

  it('drops a stand-in name only when it is its own word, never the end of a model name', () => {
    const real = ['/media/inventory/1971-chevrolet-el-camino-photo-1.jpg', '/media/fiat-uno-photo-2.jpg', '/media/renault-reno-photo.jpg', '/media/casinoPicture.jpg', '/media/UNOPHOTO.JPG'];
    for (const p of real) expect(isPlaceholderPhoto(`https://cdn.dealer.test${p}`), p).toBe(false);
    const standIns = ['/img/no-image.png', '/img/noimage.gif', '/img/stock-no-photo.jpg', '/img/NoImageAvailable.jpg', '/img/vehicleNoImage.png', '/getimage.aspx?file=nophoto.jpg', '/img/no%20pic.jpg'];
    for (const p of standIns) expect(isPlaceholderPhoto(`https://cdn.dealer.test${p}`), p).toBe(true);
    const f = normalizePhotos(['/media/inventory/1971-chevrolet-el-camino-photo-1.jpg', '/img/no-photo.jpg'], { ...at, url: page });
    expect(f.value).toEqual([{ url: 'https://www.dealer.test/media/inventory/1971-chevrolet-el-camino-photo-1.jpg', position: 0 }]);
  });

  it('is missing when only placeholders are listed', () => {
    const f = normalizePhotos(['/images/placeholder.jpg', '/images/noimage.gif'], { ...at, url: page });
    expect(f).toMatchObject({ value: null, provenance: 'missing', evidence: { rule: 'only placeholder or unusable photo addresses' } });
  });
});
