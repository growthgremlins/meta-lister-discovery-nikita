/**
 * Where a testmarket account's web address may point: our own test app on this machine or on a private network, never
 * a public site (Meta's included). The same limits as the pilot certificate authority (scripts/pilot-ca.sh): loopback,
 * 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, localhost, and names ending in .lan, .internal or .home.arpa.
 * It is an allow-list on purpose: refusing known sites would need their names in product code, and would let every
 * other site through.
 */
const PRIVATE_NAME_SUFFIXES = ['.lan', '.internal', '.home.arpa'];

function ipv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number) as [number, number, number, number];
  return parts.every((part) => part <= 255) ? parts : null;
}

/** True for loopback and private-network addresses, localhost and private names. Case and a trailing dot are ignored. */
export function isApprovedTestHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  const ip = ipv4(host);
  if (ip) {
    const [a, b] = ip;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

/**
 * Why a testmarket account may not use this web address, or null when it may. The reason completes the sentence
 * "a testmarket account's web address ...". The URL parser normalises the host first (for example 2130706433 becomes
 * 127.0.0.1), so a disguised address is judged by what it really is.
 */
export function testmarketAddressProblem(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'is not a web address';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must start with http:// or https://';
  if (!isApprovedTestHost(url.hostname)) {
    return 'must be our own test app: a loopback or private-network address, localhost, or a name ending in .lan, .internal or .home.arpa';
  }
  return null;
}
