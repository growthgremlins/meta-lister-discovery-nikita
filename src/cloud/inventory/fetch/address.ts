import { domainToASCII } from 'node:url';

/*
 * Which addresses the inventory fetcher may connect to. The rule is "public unicast only": everything that reaches the
 * machine itself, its private network, its cloud provider's metadata service, or something the address merely embeds
 * (IPv4-mapped, NAT64, 6to4, Teredo) is refused. IPv6 is checked as an allow-list (global unicast 2000::/3 and nothing
 * else), so a range nobody thought of stays closed.
 */

export interface AddressPolicy {
  /** Loopback only (127.0.0.0/8 and ::1). Set solely through the test-only token; see test-only.ts. */
  allowLoopback?: boolean;
}

type V4Rule = readonly [network: readonly [number, number, number, number], prefix: number, reason: string];

const V4_REFUSED: readonly V4Rule[] = [
  [[0, 0, 0, 0], 8, 'unspecified or "this network" address'],
  [[10, 0, 0, 0], 8, 'private address (RFC 1918)'],
  [[100, 64, 0, 0], 10, 'carrier-grade NAT address (RFC 6598)'],
  [[127, 0, 0, 0], 8, 'loopback address'],
  [[169, 254, 0, 0], 16, 'link-local address (cloud metadata lives here)'],
  [[172, 16, 0, 0], 12, 'private address (RFC 1918)'],
  [[192, 0, 0, 0], 24, 'IETF protocol assignment'],
  [[192, 0, 2, 0], 24, 'documentation address'],
  [[192, 88, 99, 0], 24, '6to4 relay anycast address'],
  [[192, 168, 0, 0], 16, 'private address (RFC 1918)'],
  [[198, 18, 0, 0], 15, 'benchmarking address'],
  [[198, 51, 100, 0], 24, 'documentation address'],
  [[203, 0, 113, 0], 24, 'documentation address'],
  [[224, 0, 0, 0], 4, 'multicast address'],
  [[240, 0, 0, 0], 4, 'reserved or broadcast address'],
  [[168, 63, 129, 16], 32, 'cloud host service address (Azure)'],
];

function parseV4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    // Strict dotted decimal: no leading zeros (often read as octal), nothing but digits.
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function parseV6(text: string): number[] | null {
  if (!/^[0-9a-fA-F:.]+$/.test(text)) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (half: string): number[] | null => {
    if (half === '') return [];
    const out: number[] = [];
    const pieces = half.split(':');
    for (const [i, piece] of pieces.entries()) {
      if (piece.includes('.')) {
        // An IPv4 tail is allowed only as the very last piece.
        if (i !== pieces.length - 1) return null;
        const v4 = parseV4(piece);
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (!head || !tail) return null;
  let all: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    all = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    all = head;
  }
  if (all.length !== 8) return null;
  return all.flatMap((g) => [g >> 8, g & 0xff]);
}

function inV4(bytes: readonly number[], [network, prefix]: V4Rule): boolean {
  for (let bit = 0; bit < prefix; bit++) {
    const i = bit >> 3;
    const mask = 0x80 >> (bit & 7);
    if ((bytes[i]! & mask) !== (network[i]! & mask)) return false;
  }
  return true;
}

function v4Problem(bytes: readonly number[], policy: AddressPolicy): string | null {
  if (policy.allowLoopback && bytes[0] === 127) return null;
  for (const rule of V4_REFUSED) if (inV4(bytes, rule)) return rule[2];
  return null;
}

function v6Problem(b: readonly number[], policy: AddressPolicy): string | null {
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zeros(0, 15) && b[15] === 1) return policy.allowLoopback ? null : 'loopback address';
  if (zeros(0, 16)) return 'unspecified address';
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return 'IPv4-mapped IPv6 address';
  if (zeros(0, 12)) return 'IPv4-compatible IPv6 address';
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return 'NAT64 address (embeds IPv4)';
  if (b[0] === 0xff) return 'multicast address';
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return 'link-local address';
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return 'site-local address';
  if ((b[0]! & 0xfe) === 0xfc) return 'unique local address (cloud metadata lives here too)';
  if ((b[0]! & 0xe0) !== 0x20) return 'not a global unicast address';
  if (b[0] === 0x20 && b[1] === 0x01 && b[2]! < 0x02) return 'IETF special-purpose address (Teredo and others)';
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return 'documentation address';
  if (b[0] === 0x20 && b[1] === 0x02) return '6to4 address (embeds IPv4)';
  if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0) return 'documentation address';
  return null;
}

/** Why the fetcher must not connect to this address, or null when it is an ordinary public address. */
export function ipAddressProblem(ip: string, policy: AddressPolicy = {}): string | null {
  const text = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  if (text.includes('%')) return 'scoped IPv6 address';
  const v4 = parseV4(text);
  if (v4) return v4Problem(v4, policy);
  if (text.includes(':')) {
    const v6 = parseV6(text);
    if (v6) return v6Problem(v6, policy);
  }
  return 'not an IP address';
}

/** True when the (already normalised) URL host is an IP literal rather than a name. */
export function isIpLiteral(host: string): boolean {
  return host.startsWith('[') || parseV4(host) !== null;
}

const LOCAL_NAMES = new Set(['localhost', 'metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);

/** Why a host name is refused before DNS is even asked, or null. Expects a normalised (lowercase ASCII) name. */
export function hostNameProblem(host: string): string | null {
  if (LOCAL_NAMES.has(host) || host.endsWith('.localhost')) return 'local or metadata host name';
  if (!host.includes('.')) return 'single-label host name';
  return null;
}

/**
 * Lowercase ASCII (punycode) form of a host name without a trailing dot, or null when it is not a valid name.
 * A leading "*." is kept, for allow-list entries that cover subdomains.
 */
export function normalizeHostName(input: string): string | null {
  const wildcard = input.startsWith('*.');
  const ascii = domainToASCII(wildcard ? input.slice(2) : input);
  const host = ascii.endsWith('.') ? ascii.slice(0, -1) : ascii;
  if (host === '' || !/^[a-z0-9_.-]+$/.test(host) || host.includes('..')) return null;
  return wildcard ? `*.${host}` : host;
}
