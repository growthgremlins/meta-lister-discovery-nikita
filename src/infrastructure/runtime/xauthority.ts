/**
 * Xauthority entry encoder (spec ADR-03). One entry: family (CARD16 big-endian), then address, display number, auth name
 * and auth data, each as a u16be length followed by its bytes. The cookie is never logged.
 */
export const FAMILY_WILD = 0xffff;
export const FAMILY_LOCAL = 256;
const AUTH_NAME = 'MIT-MAGIC-COOKIE-1';

function field(bytes: Buffer): Buffer {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

export interface XauthorityEntry {
  family: number;
  address: string;
  number: string;
  cookie: Buffer;
}

export function encodeXauthorityEntry(e: XauthorityEntry): Buffer {
  if (e.cookie.length !== 16) throw new Error('cookie must be 16 bytes');
  const fam = Buffer.alloc(2);
  fam.writeUInt16BE(e.family, 0);
  return Buffer.concat([
    fam,
    field(Buffer.from(e.address, 'latin1')),
    field(Buffer.from(e.number, 'latin1')),
    field(Buffer.from(AUTH_NAME, 'latin1')),
    field(e.cookie),
  ]);
}

/** Primary layout: FamilyWild, empty address and display number (matches any display). */
export function encodeWildXauthority(cookie: Buffer): Buffer {
  return encodeXauthorityEntry({ family: FAMILY_WILD, address: '', number: '', cookie });
}

/** Fallback layout (U1): FamilyLocal, hostname and display number, written once -displayfd has given n. */
export function encodeLocalXauthority(cookie: Buffer, hostname: string, displayNumber: number): Buffer {
  return encodeXauthorityEntry({ family: FAMILY_LOCAL, address: hostname, number: String(displayNumber), cookie });
}
