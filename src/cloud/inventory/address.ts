import { isApprovedTestHost } from '../../shared/test-hosts.js';

/**
 * Static sanity check of an inventory source's address, done when a source is saved. A source must be the
 * dealership's own public website: http(s), no credentials, no localhost or private-network names, and no IP literal
 * in a private, loopback, link-local, shared, documentation or multicast range (cloud metadata at 169.254.169.254
 * included).
 *
 * This is NOT the whole defence against server-side request forgery. A public name can still resolve to a private
 * address (DNS rebinding), so the fetcher must check every resolved address at connect time and stay on the source's
 * origin. This check only stops obviously wrong addresses from being stored.
 */
export interface AddressCheckOptions {
  /**
   * Also allow our own test hosts (loopback, private networks, localhost, .lan/.internal/.home.arpa), for the
   * synthetic fixture sites under test/fixtures/dealer-sites/. Only tests pass this; the admin API never does.
   * Link-local addresses (cloud metadata) stay refused.
   */
  allowTestHosts?: boolean;
}

// Special-use and private names that never point at a public website.
const LOCAL_NAME_SUFFIXES = ['.localhost', '.localdomain', '.local', '.lan', '.internal', '.home.arpa'];

type V4 = [number, number, number, number];

function parseV4(host: string): V4 | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number) as V4;
  return parts.every((part) => part <= 255) ? parts : null;
}

/** Why an IPv4 address is not a public website's address, or null when it is. */
function v4Problem([a, b, c]: V4): string | null {
  if (a === 0) return 'is an unspecified address';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'is a private-network address';
  if (a === 127) return 'is a loopback address';
  if (a === 169 && b === 254) return 'is a link-local address (cloud metadata lives there)';
  if (a === 100 && b >= 64 && b <= 127) return 'is a shared carrier-grade NAT address';
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'is a reserved address';
  if (a === 198 && (b === 18 || b === 19)) return 'is a benchmarking address';
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return 'is a documentation address';
  if (a >= 224) return 'is a multicast or reserved address';
  return null;
}

/** The eight 16-bit groups of an IPv6 literal (without brackets), or null when it is not one. */
function parseV6(literal: string): number[] | null {
  let text = literal.toLowerCase();
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text); // a trailing dotted quad, as in ::ffff:10.0.0.1
  if (dotted) {
    const v4 = parseV4(dotted[2]!);
    if (!v4) return null;
    tail.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
    text = dotted[1]!.endsWith('::') ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const group = (part: string) => (part === '' ? [] : part.split(':'));
  const head = group(halves[0] ?? '');
  const rest = halves.length === 2 ? group(halves[1] ?? '') : [];
  if (![...head, ...rest].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 && known !== 8) return null;
  if (halves.length === 2 && known > 7) return null;
  const zeros = new Array<number>(8 - known).fill(0);
  return [...head.map((g) => parseInt(g, 16)), ...(halves.length === 2 ? zeros : []), ...rest.map((g) => parseInt(g, 16)), ...tail];
}

/** The IPv4 address held in two 16-bit groups. */
const v4Of = (high: number, low: number): V4 => [high >> 8, high & 0xff, low >> 8, low & 0xff];

/**
 * Why an IPv6 address is not a public website's address, or null when it is. A form that carries an IPv4 address is
 * judged by that address: IPv4-mapped ::ffff:a.b.c.d, SIIT ::ffff:0:a.b.c.d, NAT64 64:ff9b::a.b.c.d, 6to4
 * 2002:aabb:ccdd::, and Teredo 2001:0:server:...:client (both the server and the inverted client address).
 */
function v6Problem(groups: number[]): string | null {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const lastV4 = v4Of(g6, g7);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0) {
    if (g4 === 0 && g5 === 0xffff) return v4Problem(lastV4); // IPv4-mapped
    if (g4 === 0xffff && g5 === 0) return v4Problem(lastV4); // SIIT (IPv4-translated)
    if (g4 === 0) {
      if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return g7 === 0 ? 'is an unspecified address' : 'is a loopback address';
      return 'is a deprecated IPv4-compatible address';
    }
  }
  if (g0 === 0x64 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return v4Problem(lastV4); // well-known NAT64 prefix 64:ff9b::/96
    // Local-use NAT64 64:ff9b:1::/48: the network picks where the IPv4 address sits, so it cannot be judged here.
    if (g2 === 1) return 'is a local-use NAT64 address';
  }
  if (g0 === 0x2002) return v4Problem(v4Of(g1, g2)); // 6to4 2002::/16
  if (g0 === 0x2001 && g1 === 0) return v4Problem(v4Of(g2, g3)) ?? v4Problem(v4Of(~g6 & 0xffff, ~g7 & 0xffff)); // Teredo 2001::/32
  if ((g0 & 0xfe00) === 0xfc00) return 'is a private-network (unique local) address';
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return 'is a link-local address';
  if ((g0 & 0xff00) === 0xff00) return 'is a multicast address';
  if (g0 === 0x2001 && g1 === 0x0db8) return 'is a documentation address';
  return null;
}

function hostProblem(host: string): string | null {
  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseV6(host.slice(1, -1));
    return groups ? v6Problem(groups) : 'is not a valid address';
  }
  const v4 = parseV4(host);
  if (v4) return v4Problem(v4);
  if (host === 'localhost' || LOCAL_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return 'is a local or private-network name';
  if (!host.includes('.')) return 'is a single-label name, not a public website';
  return null;
}

function isLinkLocal(host: string): boolean {
  const v4 = parseV4(host);
  if (v4) return v4[0] === 169 && v4[1] === 254;
  const groups = host.startsWith('[') ? parseV6(host.slice(1, -1)) : null;
  return groups !== null && (groups[0]! & 0xffc0) === 0xfe80;
}

/**
 * Why this address may not be an inventory source, or null when it may. The reason completes the sentence
 * "an inventory source address ...". The URL parser normalizes the host first (2130706433 becomes 127.0.0.1, and
 * [::ffff:10.0.0.1] becomes [::ffff:a00:1]), so a disguised address is judged by what it really is.
 */
export function inventoryAddressProblem(address: string, options: AddressCheckOptions = {}): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'is not a web address';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must start with http:// or https://';
  if (url.username || url.password) return 'must not contain a user name or password';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return 'has no host name';
  if (options.allowTestHosts && isApprovedTestHost(host) && !isLinkLocal(host)) return null;
  const problem = hostProblem(host);
  return problem ? `${problem}: ${host}` : null;
}

/** The stored form of a source address: the URL parser's normalized form (lower-case scheme and host) without a #fragment. */
export function normalizeInventoryBaseUrl(address: string): string {
  const url = new URL(address);
  url.hash = '';
  return url.href;
}
