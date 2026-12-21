import net from 'node:net';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { buildConnectionRequest } from '../../infrastructure/runtime/x11_handshake.js';

/**
 * Pure-Node X11 client for the Store-UI operator (D35) and headed tests: XTEST input (keys, pointer), window listing and screen capture on the test's
 * own Xvfb display. Used to answer Chrome's native dialogs (they are browser UI, outside any page Playwright can reach).
 *
 * The MIT-MAGIC-COOKIE-1 value is read from the lease's Xauthority file, kept in a closure, and never logged or put in
 * an error. Connects over the display's unix socket only (Xvfb runs with -nolisten tcp).
 */
const COOKIE_NAME = 'MIT-MAGIC-COOKIE-1';

export function readXauthorityCookie(path: string): Buffer {
  const raw = readFileSync(path);
  let at = 0;
  const field = (): Buffer => {
    if (at + 2 > raw.length) throw new Error('Xauthority: truncated entry');
    const len = raw.readUInt16BE(at);
    at += 2;
    if (at + len > raw.length) throw new Error('Xauthority: truncated field');
    const out = raw.subarray(at, at + len);
    at += len;
    return out;
  };
  while (at < raw.length) {
    at += 2; // family
    field(); // address
    field(); // display number
    const name = field().toString('latin1');
    const data = field();
    if (name === COOKIE_NAME && data.length === 16) return Buffer.from(data);
  }
  throw new Error('Xauthority: no MIT-MAGIC-COOKIE-1 entry');
}

export const KEYSYM = { Tab: 0xff09, Return: 0xff0d, Escape: 0xff1b, space: 0x20 } as const;

export interface X11Window {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  viewable: boolean;
}

export interface Rgba {
  width: number;
  height: number;
  /** RGB, 3 bytes per pixel, row-major */
  rgb: Buffer;
}

interface Pending {
  resolve: (b: Buffer) => void;
  reject: (e: Error) => void;
}

export class X11Input {
  private buf: Buffer = Buffer.alloc(0);
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private xtestOpcode = 0;
  private keymap = new Map<number, number>();
  /** keysym -> the key and whether Shift gives it (columns 0 and 1 of the keyboard mapping). */
  private keyslots = new Map<number, { code: number; shift: boolean }>();
  private closed = false;

  private constructor(
    private readonly socket: net.Socket,
    readonly root: number,
    readonly screenWidth: number,
    readonly screenHeight: number,
    private readonly minKeycode: number,
    private readonly maxKeycode: number,
    private readonly lsbImages: boolean,
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    const fail = (why: string) => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error(`X11: ${why}`));
      this.pending.clear();
    };
    socket.on('error', (err) => fail(`socket error ${(err as NodeJS.ErrnoException).code ?? ''}`));
    socket.on('close', () => fail('connection closed'));
    socket.resume();
  }

  /** Opens a client connection to display ":<n>" with the cookie from the lease's Xauthority file. */
  static async connect(display: string, xauthorityPath: string, timeoutMs = 5_000): Promise<X11Input> {
    const n = /^:(\d+)$/.exec(display)?.[1];
    if (!n) throw new Error('X11: display must look like :<n>');
    const cookie = readXauthorityCookie(xauthorityPath);
    const socket = net.createConnection({ path: `/tmp/.X11-unix/X${n}` });
    const setup = await new Promise<Buffer>((resolve, reject) => {
      let got = Buffer.alloc(0);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('X11: setup timeout'));
      }, timeoutMs);
      const onData = (chunk: Buffer) => {
        got = Buffer.concat([got, chunk]);
        if (got.length < 8) return;
        const total = 8 + got.readUInt16LE(6) * 4;
        if (got.length < total) return;
        clearTimeout(timer);
        socket.pause();
        socket.off('data', onData);
        if (got[0] !== 1) {
          socket.destroy();
          return reject(new Error(`X11: setup refused (status ${String(got[0])})`));
        }
        if (got.length > total) socket.unshift(got.subarray(total));
        resolve(got.subarray(0, total));
      };
      socket.on('data', onData);
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`X11: socket error ${(err as NodeJS.ErrnoException).code ?? ''}`));
      });
      socket.once('connect', () => socket.write(buildConnectionRequest(cookie)));
    });
    cookie.fill(0);
    const vendorLen = setup.readUInt16LE(24);
    const formats = setup[29]!;
    const screenAt = 40 + Math.ceil(vendorLen / 4) * 4 + formats * 8;
    const x = new X11Input(
      socket,
      setup.readUInt32LE(screenAt),
      setup.readUInt16LE(screenAt + 20),
      setup.readUInt16LE(screenAt + 22),
      setup[34]!,
      setup[35]!,
      setup[30] === 0,
    );
    await x.init();
    return x;
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 32) return;
      const kind = this.buf[0]!;
      const total = kind === 1 || (kind & 0x7f) === 35 ? 32 + this.buf.readUInt32LE(4) * 4 : 32; // reply or GenericEvent
      if (this.buf.length < total) return;
      const msg = this.buf.subarray(0, total);
      this.buf = this.buf.subarray(total);
      const seq = msg.readUInt16LE(2);
      const p = this.pending.get(seq);
      if (!p) continue; // events and replies nobody waits for
      this.pending.delete(seq);
      if (kind === 0) p.reject(new Error(`X11: error code ${String(msg[1])} for request seq ${String(seq)}`));
      else p.resolve(Buffer.from(msg));
    }
  }

  private send(req: Buffer, wantReply: boolean): Promise<Buffer> | null {
    if (this.closed) throw new Error('X11: connection closed');
    if (req.length % 4 !== 0) throw new Error('X11: request not padded');
    this.seq = (this.seq + 1) & 0xffff;
    const seq = this.seq;
    let out: Promise<Buffer> | null = null;
    if (wantReply) out = new Promise((resolve, reject) => this.pending.set(seq, { resolve, reject }));
    this.socket.write(req);
    return out;
  }

  private request(req: Buffer): Promise<Buffer> {
    return this.send(req, true)!;
  }

  private async init(): Promise<void> {
    const name = Buffer.from('XTEST', 'latin1');
    const padded = Math.ceil(name.length / 4) * 4;
    const req = Buffer.alloc(8 + padded);
    req[0] = 98; // QueryExtension
    req.writeUInt16LE((8 + padded) / 4, 2);
    req.writeUInt16LE(name.length, 4);
    name.copy(req, 8);
    const reply = await this.request(req);
    if (reply[8] !== 1) throw new Error('X11: the XTEST extension is not present');
    this.xtestOpcode = reply[9]!;

    const count = this.maxKeycode - this.minKeycode + 1;
    const km = Buffer.alloc(8);
    km[0] = 101; // GetKeyboardMapping
    km.writeUInt16LE(2, 2);
    km[4] = this.minKeycode;
    km[5] = count;
    const map = await this.request(km);
    const perCode = map[1]!;
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < perCode; j++) {
        const sym = map.readUInt32LE(32 + (i * perCode + j) * 4);
        if (sym && !this.keymap.has(sym)) this.keymap.set(sym, this.minKeycode + i);
        if (sym && j < 2 && !this.keyslots.has(sym)) this.keyslots.set(sym, { code: this.minKeycode + i, shift: j === 1 });
      }
    }
  }

  /** Presses (true) or releases a key by its symbol; for held modifiers around key(). */
  keyState(keysym: number, down: boolean): void {
    this.fake(down ? 2 : 3, this.keycodeFor(keysym));
  }

  /** Presses (true) or releases a pointer button where the pointer is (1 left, 2 middle, 3 right, 4-7 wheel). */
  buttonState(button: number, down: boolean): void {
    this.fake(down ? 4 : 5, button);
  }

  /**
   * Types one character that the keyboard has: its key, with Shift when the mapping says so. Answers false, and presses
   * nothing, for a character with no key. (Lending such a character a spare keycode with ChangeKeyboardMapping was
   * tried on 2026-12-04: the X server takes the mapping, Chromium does not type the character.)
   */
  async typeChar(codepoint: number): Promise<boolean> {
    const keysym = codepoint >= 0x20 && codepoint <= 0xff && !(codepoint >= 0x7f && codepoint < 0xa0) ? codepoint : 0x01000000 | codepoint;
    const slot = this.keyslots.get(keysym);
    const shift = this.keymap.get(0xffe1);
    if (!slot || (slot.shift && shift === undefined)) return false;
    if (slot.shift) this.fake(2, shift!);
    this.fake(2, slot.code);
    this.fake(3, slot.code);
    if (slot.shift) this.fake(3, shift!);
    await this.sync();
    return true;
  }

  /** Round trip (GetInputFocus) so every earlier request has been processed by the server. */
  async sync(): Promise<void> {
    const req = Buffer.alloc(4);
    req[0] = 43;
    req.writeUInt16LE(1, 2);
    await this.request(req);
  }

  private fake(type: number, detail: number, rootX = 0, rootY = 0): void {
    const req = Buffer.alloc(36);
    req[0] = this.xtestOpcode;
    req[1] = 2; // FakeInput
    req.writeUInt16LE(9, 2);
    req[4] = type;
    req[5] = detail;
    req.writeUInt32LE(0, 8); // no delay
    req.writeUInt32LE(type === 6 ? this.root : 0, 12);
    req.writeInt16LE(rootX, 24);
    req.writeInt16LE(rootY, 26);
    this.send(req, false);
  }

  keycodeFor(keysym: number): number {
    const code = this.keymap.get(keysym);
    if (code === undefined) throw new Error(`X11: no keycode for keysym 0x${keysym.toString(16)}`);
    return code;
  }

  async key(keysym: number): Promise<void> {
    const code = this.keycodeFor(keysym);
    this.fake(2, code);
    this.fake(3, code);
    await this.sync();
  }

  async move(x: number, y: number): Promise<void> {
    this.fake(6, 0, Math.round(x), Math.round(y));
    await this.sync();
  }

  async click(x: number, y: number, button = 1): Promise<void> {
    await this.move(x, y);
    await new Promise((r) => setTimeout(r, 60));
    this.fake(4, button);
    await new Promise((r) => setTimeout(r, 60));
    this.fake(5, button);
    await this.sync();
  }

  /** Children of the root window, with geometry and whether they are viewable (map state 2). */
  async topLevelWindows(): Promise<X11Window[]> {
    const qt = Buffer.alloc(8);
    qt[0] = 15; // QueryTree
    qt.writeUInt16LE(2, 2);
    qt.writeUInt32LE(this.root, 4);
    const tree = await this.request(qt);
    const n = tree.readUInt16LE(16);
    const ids: number[] = [];
    for (let i = 0; i < n; i++) ids.push(tree.readUInt32LE(32 + i * 4));
    const out: X11Window[] = [];
    for (const id of ids) {
      try {
        const ga = Buffer.alloc(8);
        ga[0] = 3; // GetWindowAttributes
        ga.writeUInt16LE(2, 2);
        ga.writeUInt32LE(id, 4);
        const attrs = await this.request(ga);
        const gg = Buffer.alloc(8);
        gg[0] = 14; // GetGeometry
        gg.writeUInt16LE(2, 2);
        gg.writeUInt32LE(id, 4);
        const geo = await this.request(gg);
        out.push({
          id,
          x: geo.readInt16LE(12),
          y: geo.readInt16LE(14),
          width: geo.readUInt16LE(16),
          height: geo.readUInt16LE(18),
          viewable: attrs[26] === 2,
        });
      } catch {
        // the window went away between QueryTree and the attribute read
      }
    }
    return out;
  }

  /** ZPixmap capture of a root-window rectangle, as packed RGB. Expects a 24/32-bit TrueColor screen (Xvfb x24). */
  async capture(x = 0, y = 0, width = this.screenWidth, height = this.screenHeight): Promise<Rgba> {
    const req = Buffer.alloc(20);
    req[0] = 73; // GetImage
    req[1] = 2; // ZPixmap
    req.writeUInt16LE(5, 2);
    req.writeUInt32LE(this.root, 4);
    req.writeInt16LE(x, 8);
    req.writeInt16LE(y, 10);
    req.writeUInt16LE(width, 12);
    req.writeUInt16LE(height, 14);
    req.writeUInt32LE(0xffffffff, 16);
    const reply = await this.request(req);
    const data = reply.subarray(32);
    const bpp = data.length / (width * height);
    if (bpp !== 4) throw new Error(`X11: unexpected ${String(bpp)} bytes per pixel`);
    const rgb = Buffer.alloc(width * height * 3);
    for (let i = 0, o = 0; i < width * height; i++, o += 3) {
      const p = i * 4;
      if (this.lsbImages) {
        rgb[o] = data[p + 2]!;
        rgb[o + 1] = data[p + 1]!;
        rgb[o + 2] = data[p]!;
      } else {
        rgb[o] = data[p + 1]!;
        rgb[o + 1] = data[p + 2]!;
        rgb[o + 2] = data[p + 3]!;
      }
    }
    return { width, height, rgb };
  }

  close(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

/** Bounding box of pixels that differ between two same-size captures (null when identical). */
export function diffBox(a: Rgba, b: Rgba, threshold = 24): { x: number; y: number; width: number; height: number } | null {
  if (a.width !== b.width || a.height !== b.height) throw new Error('diffBox: size mismatch');
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  for (let yy = 0; yy < a.height; yy++) {
    for (let xx = 0; xx < a.width; xx++) {
      const o = (yy * a.width + xx) * 3;
      const d = Math.abs(a.rgb[o]! - b.rgb[o]!) + Math.abs(a.rgb[o + 1]! - b.rgb[o + 1]!) + Math.abs(a.rgb[o + 2]! - b.rgb[o + 2]!);
      if (d > threshold) {
        if (xx < minX) minX = xx;
        if (yy < minY) minY = yy;
        if (xx > maxX) maxX = xx;
        if (yy > maxY) maxY = yy;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export interface Blob {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
}

type Region = { x: number; y: number; width: number; height: number };

/**
 * Connected regions of "prominent button" pixels (a saturated blue fill) inside a capture, button-sized only.
 * NOTE: the prominent button is the dialog's DEFAULT button, not necessarily the accepting one. Chrome's extension
 * "has requested additional permissions" prompt makes Deny the filled default and Allow the pale tonal button
 * (observed headed, Chrome 156 on Linux); use dialogButtons + twoButtonRow to pick by position instead.
 */
export function prominentButtons(img: Rgba, region?: Region): Blob[] {
  return buttonBlobs(img, region, (r, g, b) => b >= 150 && b - r >= 80 && b - g >= 40);
}

/** Chrome's pale "tonal" dialog button fill (GM3, e.g. #d3e3fd); white, greys and the dimmed scrim do not match. */
function isTonal(r: number, g: number, b: number): boolean {
  return r >= 180 && g >= 200 && b >= 235 && b - r >= 20 && b - g >= 8;
}

export interface ButtonBlob extends Blob {
  kind: 'filled' | 'tonal';
}

/** Button-shaped blobs of both Chrome dialog-button styles, filled (prominent) and tonal, in one list. */
export function dialogButtons(img: Rgba, region?: Region): ButtonBlob[] {
  return [
    ...prominentButtons(img, region).map((b) => ({ ...b, kind: 'filled' as const })),
    ...buttonBlobs(img, region, isTonal).map((b) => ({ ...b, kind: 'tonal' as const })),
  ];
}

/**
 * The single row of exactly two adjacent dialog buttons, left to right: same vertical band and height, a gap of at
 * most 48 px. Null when there is no such pair or more than one, so a caller fails closed instead of guessing.
 */
export function twoButtonRow(blobs: ButtonBlob[]): [ButtonBlob, ButtonBlob] | null {
  const sorted = [...blobs].sort((a, b) => a.x - b.x);
  const pairs: [ButtonBlob, ButtonBlob][] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i]!;
      const b = sorted[j]!;
      const gap = b.x - (a.x + a.width);
      const sameBand = Math.abs(a.y + a.height / 2 - (b.y + b.height / 2)) <= 4 && Math.abs(a.height - b.height) <= 6;
      if (sameBand && gap >= 0 && gap <= 48) pairs.push([a, b]);
    }
  }
  if (pairs.length !== 1) return null;
  const [a, b] = pairs[0]!;
  const inRow = sorted.filter((c) => Math.abs(c.y + c.height / 2 - (a.y + a.height / 2)) <= 4 && c.x + c.width >= a.x - 48 && c.x <= b.x + b.width + 48);
  return inRow.length === 2 ? [a, b] : null;
}

function buttonBlobs(img: Rgba, region: Region | undefined, match: (r: number, g: number, b: number) => boolean): Blob[] {
  const r0 = region ?? { x: 0, y: 0, width: img.width, height: img.height };
  const isBlue = (o: number) => match(img.rgb[o]!, img.rgb[o + 1]!, img.rgb[o + 2]!);
  const seen = new Uint8Array(img.width * img.height);
  const blobs: Blob[] = [];
  for (let yy = r0.y; yy < r0.y + r0.height; yy++) {
    for (let xx = r0.x; xx < r0.x + r0.width; xx++) {
      const idx = yy * img.width + xx;
      if (seen[idx] || !isBlue(idx * 3)) continue;
      let minX = xx;
      let maxX = xx;
      let minY = yy;
      let maxY = yy;
      let pixels = 0;
      const stack = [idx];
      seen[idx] = 1;
      while (stack.length) {
        const cur = stack.pop()!;
        pixels++;
        const cx = cur % img.width;
        const cy = (cur - cx) / img.width;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (const [nx, ny] of [
          [cx + 1, cy],
          [cx - 1, cy],
          [cx, cy + 1],
          [cx, cy - 1],
        ] as const) {
          if (nx < r0.x || ny < r0.y || nx >= r0.x + r0.width || ny >= r0.y + r0.height) continue;
          const ni = ny * img.width + nx;
          if (!seen[ni] && isBlue(ni * 3)) {
            seen[ni] = 1;
            stack.push(ni);
          }
        }
      }
      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      if (w >= 30 && w <= 300 && h >= 16 && h <= 60 && pixels >= w * h * 0.5) blobs.push({ x: minX, y: minY, width: w, height: h, pixels });
    }
  }
  return blobs;
}

/** PNG (RGB, 8-bit) of a capture or a crop of it. Test evidence only: these are fake-site screens. */
export function toPng(img: Rgba, crop?: { x: number; y: number; width: number; height: number }): Buffer {
  const c = crop ?? { x: 0, y: 0, width: img.width, height: img.height };
  const rows: Buffer[] = [];
  for (let yy = c.y; yy < c.y + c.height; yy++) {
    const row = Buffer.alloc(1 + c.width * 3);
    img.rgb.copy(row, 1, (yy * img.width + c.x) * 3, (yy * img.width + c.x + c.width) * 3);
    rows.push(row);
  }
  const crcTable = new Uint32Array(256).map((_, n) => {
    let v = n;
    for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
    return v >>> 0;
  });
  const crc = (b: Buffer) => {
    let v = 0xffffffff;
    for (const byte of b) v = crcTable[(v ^ byte) & 0xff]! ^ (v >>> 8);
    return (v ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(c.width, 0);
  ihdr.writeUInt32BE(c.height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
