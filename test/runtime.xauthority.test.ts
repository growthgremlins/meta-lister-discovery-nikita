import { describe, expect, it } from 'vitest';
import { encodeLocalXauthority, encodeWildXauthority } from '../src/infrastructure/runtime/xvfb_provider.js';

const cookie = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const name = Buffer.from('MIT-MAGIC-COOKIE-1', 'latin1').toString('hex');

describe('Xauthority encoder', () => {
  it('FamilyWild is byte exact', () => {
    const expected = 'ffff' + '0000' + '0000' + '0012' + name + '0010' + cookie.toString('hex');
    expect(encodeWildXauthority(cookie).toString('hex')).toBe(expected);
    expect(encodeWildXauthority(cookie).length).toBe(2 + 2 + 2 + 2 + 18 + 2 + 16);
  });
  it('FamilyLocal fallback is byte exact', () => {
    const host = Buffer.from('box', 'latin1').toString('hex');
    const expected = '0100' + '0003' + host + '0001' + '37' + '0012' + name + '0010' + cookie.toString('hex');
    expect(encodeLocalXauthority(cookie, 'box', 7).toString('hex')).toBe(expected);
  });
  it('rejects a wrong-size cookie', () => {
    expect(() => encodeWildXauthority(Buffer.alloc(15))).toThrow();
  });
});
