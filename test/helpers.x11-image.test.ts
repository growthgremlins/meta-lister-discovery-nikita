import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { diffBox, dialogButtons, prominentButtons, toPng, twoButtonRow, type Rgba } from './helpers/x11-input.js';

/** Pure image helpers behind the headed Store UI probe's permission-dialog click (no X server needed). */
function canvas(width: number, height: number, rgb: [number, number, number] = [255, 255, 255]): Rgba {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) buf.set(rgb, i * 3);
  return { width, height, rgb: buf };
}
function fill(img: Rgba, x: number, y: number, w: number, h: number, rgb: [number, number, number]): void {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) img.rgb.set(rgb, (yy * img.width + xx) * 3);
}

describe('x11-input image helpers', () => {
  it('prominentButtons finds the blue accept button and ignores the pale cancel button, text-sized specks and the region outside', () => {
    const img = canvas(400, 200);
    fill(img, 180, 140, 90, 36, [0xd3, 0xe3, 0xfd]); // pale tonal "Cancel"
    fill(img, 290, 140, 80, 36, [0x0b, 0x57, 0xd0]); // GM3 prominent "Allow"
    fill(img, 20, 20, 6, 10, [0x0b, 0x57, 0xd0]); // a blue glyph, too small
    fill(img, 20, 60, 80, 30, [0x0b, 0x57, 0xd0]); // a blue block above the searched region
    const blobs = prominentButtons(img, { x: 0, y: 100, width: 400, height: 100 });
    expect(blobs).toEqual([{ x: 290, y: 140, width: 80, height: 36, pixels: 80 * 36 }]);
    expect(prominentButtons(img).map((b) => [b.x, b.y])).toEqual([
      [20, 60],
      [290, 140],
    ]);
  });

  it("dialogButtons + twoButtonRow pick the observed Chrome permission row: filled default Deny, tonal Allow trailing", () => {
    // Layout seen headed (Chrome 156, Linux): the scrim dims the window, Deny is the filled default, Allow is tonal.
    const img = canvas(900, 400, [0x6b, 0x6b, 0x6b]);
    fill(img, 420, 80, 450, 215, [255, 255, 255]); // dialog body
    fill(img, 700, 237, 70, 38, [0x0b, 0x57, 0xd0]); // Deny (filled)
    fill(img, 778, 237, 70, 38, [0xd3, 0xe3, 0xfd]); // Allow (tonal)
    fill(img, 20, 300, 80, 36, [0x0b, 0x57, 0xd0]); // a lone filled button elsewhere
    fill(img, 0, 0, 900, 40, [0xd3, 0xe3, 0xfd]); // a tonal tab strip, far too wide
    const blobs = dialogButtons(img);
    const row = twoButtonRow(blobs);
    expect(row?.map((b) => [b.kind, b.x, b.y, b.width, b.height])).toEqual([
      ['filled', 700, 237, 70, 38],
      ['tonal', 778, 237, 70, 38],
    ]);
    // A third button in the same row, or two separate rows, is ambiguous: fail closed.
    fill(img, 856, 237, 40, 38, [0xd3, 0xe3, 0xfd]);
    expect(twoButtonRow(dialogButtons(img))).toBeNull();
    const two = canvas(900, 400, [0x6b, 0x6b, 0x6b]);
    for (const y of [100, 250]) {
      fill(two, 100, y, 70, 38, [0x0b, 0x57, 0xd0]);
      fill(two, 178, y, 70, 38, [0xd3, 0xe3, 0xfd]);
    }
    expect(twoButtonRow(dialogButtons(two))).toBeNull();
    expect(twoButtonRow([])).toBeNull();
  });

  it('diffBox bounds the changed pixels and returns null when nothing changed', () => {
    const a = canvas(50, 40);
    const b = canvas(50, 40);
    expect(diffBox(a, b)).toBeNull();
    fill(b, 10, 5, 7, 3, [0, 0, 0]);
    fill(b, 30, 20, 1, 1, [0, 0, 0]);
    expect(diffBox(a, b)).toEqual({ x: 10, y: 5, width: 21, height: 16 });
    expect(() => diffBox(a, canvas(10, 10))).toThrow(/size mismatch/);
  });

  it('toPng writes a valid RGB PNG of the crop', () => {
    const img = canvas(8, 6, [1, 2, 3]);
    fill(img, 2, 1, 3, 2, [200, 100, 50]);
    const png = toPng(img, { x: 2, y: 1, width: 3, height: 2 });
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(3);
    expect(png.readUInt32BE(20)).toBe(2);
    const idatAt = png.indexOf('IDAT');
    const raw = inflateSync(png.subarray(idatAt + 4, idatAt + 4 + png.readUInt32BE(idatAt - 4)));
    expect(raw.length).toBe(2 * (1 + 3 * 3));
    expect([...raw.subarray(1, 4)]).toEqual([200, 100, 50]);
  });
});
