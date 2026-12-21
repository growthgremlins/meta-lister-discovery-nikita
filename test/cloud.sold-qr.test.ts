// The QR code drawn for a Sold page link (task sold-2-rep-sold-page). The known answers below were checked outside the
// repo when the encoder was written: OpenCV's QRCodeDetector decoded both back to the exact text at eight scales, the
// finder, timing, alignment, format and version modules matched the segno reference encoder cell for cell, and every
// Reed-Solomon block had zero syndromes. These tests pin that result.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { qrMatrix, qrSvg } from '../src/cloud/dashboard/qr.js';

const LINK = 'https://dealer.example.com/sold/#Qx7mB2vN9kLp4RsT8wYz1AbCdEfGhIjKlMnOpQrStUv';

function hash(m: boolean[][]): string {
  return createHash('sha256')
    .update(m.map((row) => row.map((d) => (d ? '1' : '0')).join('')).join('\n'))
    .digest('hex');
}

/** Reads the 15 format bits beside the top-left finder (bit 14 first) and removes the fixed XOR pattern. */
function format(m: boolean[][]): { level: number; mask: number; bits: number } {
  let bits = 0;
  for (let i = 14; i >= 9; i--) bits = (bits << 1) | (m[8]![14 - i]! ? 1 : 0);
  bits = (bits << 1) | (m[8]![7]! ? 1 : 0);
  bits = (bits << 1) | (m[8]![8]! ? 1 : 0);
  bits = (bits << 1) | (m[7]![8]! ? 1 : 0);
  for (let i = 5; i >= 0; i--) bits = (bits << 1) | (m[i]![8]! ? 1 : 0);
  const raw = bits ^ 0x5412;
  return { level: raw >>> 13, mask: (raw >>> 10) & 7, bits: raw };
}

function bchValid(raw: number): boolean {
  let rem = raw >>> 10;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((raw >>> 10) << 10 | (rem & 0x3ff)) === raw;
}

function finderAt(m: boolean[][], x0: number, y0: number): boolean {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      if (m[y0 + dy]![x0 + dx] !== (ring !== 2)) return false;
    }
  }
  return true;
}

describe('Sold page QR code', () => {
  it('draws a realistic Sold link as the known version 5 code', () => {
    const m = qrMatrix(LINK);
    expect(m.length).toBe(37);
    expect(m.every((row) => row.length === 37)).toBe(true);
    expect(hash(m)).toBe('67396fb74ad7f1791f629e5bc630c7a84eec0023f8eca3a03288dcd500d4bd2d');
  });

  it('draws a one-character text as the known version 1 code', () => {
    expect(hash(qrMatrix('A'))).toBe('bc9009ae87ca68f1d256b69eb26362086d73d9f0b95f1e9f3dccae752626c3b6');
  });

  it('has the three finders, the timing lines and a valid level M format field', () => {
    for (const text of ['A', LINK, 'x'.repeat(200)]) {
      const m = qrMatrix(text);
      const n = m.length;
      expect(finderAt(m, 0, 0)).toBe(true);
      expect(finderAt(m, n - 7, 0)).toBe(true);
      expect(finderAt(m, 0, n - 7)).toBe(true);
      for (let i = 8; i < n - 8; i++) {
        expect(m[6]![i]).toBe(i % 2 === 0);
        expect(m[i]![6]).toBe(i % 2 === 0);
      }
      expect(m[n - 8]![8]).toBe(true); // the always-dark module
      const f = format(m);
      expect(f.level).toBe(0); // level M
      expect(bchValid(f.bits)).toBe(true);
    }
  });

  it('grows the version with the text and refuses text that does not fit', () => {
    expect(qrMatrix('a'.repeat(14)).length).toBe(21);
    expect(qrMatrix('a'.repeat(15)).length).toBe(25);
    expect(qrMatrix('a'.repeat(400)).length).toBe(77);
    expect(() => qrMatrix('a'.repeat(2000))).toThrow(/too long/);
  });

  it('renders an inline SVG with a light border, no script and an escaped label', () => {
    const svg = qrSvg(LINK, { pixels: 200, label: 'Sold page link for <Sam>' });
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 45 45"')).toBe(true);
    expect(svg).toContain('width="200"');
    expect(svg).toContain('aria-label="Sold page link for Sam"');
    expect(svg).not.toMatch(/<script|href=|on\w+=/i);
    expect(svg).not.toContain(LINK);
  });
});
