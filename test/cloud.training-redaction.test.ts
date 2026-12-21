// Redaction for the reply training export (#471). Every sample is synthetic but shaped like what buyers really write on
// Facebook Marketplace: names, phone numbers in every common format, emails, profile and listing links, Facebook ids and
// street addresses. The vehicle's year, make, model and price must survive. Nothing here reads a database or a network.
import { describe, expect, it } from 'vitest';
import { createTrainingRedactor, hashExternalId, redactTrainingText } from '../src/cloud/services/training-redaction.js';

const names = ['Maria Gonzalez', 'Sam Seller'];

describe('redactTrainingText', () => {
  it.each([
    ['(312) 555-0187', 'call me at (312) 555-0187 after 5'],
    ['312-555-0187', 'my cell is 312-555-0187'],
    ['312.555.0187', 'text 312.555.0187'],
    ['312 555 0187', 'number 312 555 0187 thanks'],
    ['3125550187', 'reach me 3125550187'],
    ['+1 312 555 0187', 'whatsapp +1 312 555 0187'],
    ['+13125550187', 'whatsapp +13125550187'],
    ['1-312-555-0187', 'call 1-312-555-0187'],
    ['+44 20 7946 0958', 'from the UK +44 20 7946 0958'],
    ['555-0187', 'my home line is 555-0187'],
  ])('removes the phone number %s', (phone, text) => {
    const out = redactTrainingText(text, { names: [] });
    expect(out).not.toContain(phone);
    expect(out).not.toMatch(/\d{3}.?\d{4}/);
    expect(out).toContain('[phone]');
  });

  it.each([
    ['maria.gonzalez84@gmail.com', 'email me maria.gonzalez84@gmail.com please'],
    ['m_gonzalez+cars@yahoo.co.uk', 'or m_gonzalez+cars@yahoo.co.uk'],
    ['MARIA@HOTMAIL.COM', 'MARIA@HOTMAIL.COM'],
  ])('removes the email %s', (email, text) => {
    const out = redactTrainingText(text, { names: [] });
    expect(out).not.toContain(email);
    expect(out).toContain('[email]');
  });

  it.each([
    'https://www.facebook.com/profile.php?id=100089234567812',
    'https://facebook.com/maria.gonzalez.5243',
    'facebook.com/marketplace/item/1209834756123456/',
    'http://m.me/maria.gonzalez.5243',
    'www.carfax.com/vehiclehistory/ar20/abc',
    'https://www.messenger.com/t/7234598712345678',
    'fb.com/maria.g',
  ])('removes the link %s', (url) => {
    const out = redactTrainingText(`see ${url} for details`, { names: [] });
    expect(out).not.toContain(url);
    expect(out).not.toMatch(/facebook|messenger|m\.me|fb\.com|carfax|\d{9,}/i);
    expect(out).toContain('[link]');
  });

  it.each([
    ['1234 N Main St', 'I live at 1234 N Main St, can you deliver?'],
    ['55 West Elm Avenue Apt 4B', 'drop it at 55 West Elm Avenue Apt 4B'],
    ['7 Oak Ridge Rd.', 'pick up from 7 Oak Ridge Rd. tomorrow'],
    ['901 Lakeshore Blvd Suite 210', 'office is 901 Lakeshore Blvd Suite 210'],
    ['2210 Cedar Creek Drive, Plano, TX 75024', 'address: 2210 Cedar Creek Drive, Plano, TX 75024'],
    ['PO Box 4471', 'mail it to PO Box 4471'],
  ])('removes the street address %s', (address, text) => {
    const out = redactTrainingText(text, { names: [] });
    expect(out).not.toContain(address);
    expect(out).toContain('[address]');
    expect(out).not.toMatch(/Main St|Elm Avenue|Oak Ridge|Lakeshore|Cedar Creek|75024|4471/);
  });

  it('removes the names it is given, any case, whole words only', () => {
    const out = redactTrainingText('Hi MARIA, this is Sam from the lot. Gonzalez family welcome. Mariachi band not included.', { names });
    expect(out).not.toMatch(/maria\b|gonzalez|\bsam\b/i);
    expect(out).toContain('Mariachi');
    expect(out).toContain('[name]');
  });

  it('removes a name a buyer introduces', () => {
    const out = redactTrainingText('Hello, my name is Darnell Washington and this is Keisha, call me Dee', { names: [] });
    expect(out).not.toMatch(/Darnell|Washington|Keisha|\bDee\b/);
  });

  it('removes long digit runs (Facebook thread and message ids pasted into text)', () => {
    const out = redactTrainingText('ref thread 1209834756123456 msg mid.$cAAAB1234567890abcdef', { names: [] });
    expect(out).not.toMatch(/1209834756123456|1234567890/);
  });

  it('keeps the vehicle year, make, model, trim, price and mileage', () => {
    const text = 'Is the 2021 Toyota Camry SE still available? Would you take $23,500 instead of $23,995? It has 42,115 miles. 2019-2021 models only, 4 doors.';
    expect(redactTrainingText(text, { names })).toBe(text);
  });

  it('keeps ordinary times, years and small numbers', () => {
    const text = 'Can I come Saturday at 10:30? I have a 2015 trade-in with 120000 miles and 2 keys.';
    expect(redactTrainingText(text, { names })).toBe(text);
    const plain = "I'm Interested. I live 20 miles down the road, is it a 2020 Ford F-150 XLT 4x4 for $31,250?";
    expect(redactTrainingText(plain, { names })).toBe(plain);
  });

  it('handles a whole real-looking message at once', () => {
    const text =
      "Hi, I'm interested in the 2018 Honda Accord EX-L for $18,900. I'm Maria Gonzalez, my number is (469) 555-0142 or email maria.g@outlook.com. " +
      'My profile https://www.facebook.com/maria.gonzalez.5243 and I am at 4512 Oak Lawn Ave, Dallas, TX 75219.';
    const out = redactTrainingText(text, { names: ['Maria Gonzalez'] });
    expect(out).toContain('2018 Honda Accord EX-L for $18,900');
    for (const leak of ['Maria', 'Gonzalez', '469', '0142', 'outlook', 'facebook', '4512', 'Oak Lawn', '75219']) expect(out).not.toContain(leak);
  });
});

describe('createTrainingRedactor', () => {
  it('hashes Facebook ids with the export salt: same id, same hash within one export; different across exports', () => {
    const a = createTrainingRedactor('salt-one');
    const b = createTrainingRedactor('salt-two');
    expect(a.id('1209834756123456')).toBe(a.id('1209834756123456'));
    expect(a.id('1209834756123456')).not.toBe(b.id('1209834756123456'));
    expect(a.id('1209834756123456')).toMatch(/^h_[0-9a-f]{16}$/);
    expect(a.id('1209834756123456')).not.toContain('1209834756123456');
    expect(a.id(null)).toBeNull();
    expect(hashExternalId('x', 'salt-one')).toBe(a.id('x'));
  });

  it('a null text stays null', () => {
    expect(createTrainingRedactor('s').text(null, [])).toBeNull();
  });
});
