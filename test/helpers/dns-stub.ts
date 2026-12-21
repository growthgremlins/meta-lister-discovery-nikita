/**
 * A stand-in for DNS in fetcher tests: no query ever leaves this process. Each name maps to one fixed answer or to a
 * sequence of answers (the last one repeats), which is how a test plays a DNS-rebinding server: a public answer first,
 * a private one after. Every lookup is recorded, so a test can prove how often the fetcher asked.
 */
export type StubAnswer = readonly string[];

export interface DnsStub {
  resolve: (hostname: string) => Promise<readonly string[]>;
  /** Every hostname asked for, in order. */
  calls: string[];
  /** How often one hostname was asked for. */
  count: (hostname: string) => number;
}

export function dnsStub(table: Record<string, StubAnswer | { sequence: readonly StubAnswer[] }>): DnsStub {
  const calls: string[] = [];
  const asked = new Map<string, number>();
  return {
    calls,
    count: (hostname) => asked.get(hostname) ?? 0,
    resolve: async (hostname) => {
      calls.push(hostname);
      const n = asked.get(hostname) ?? 0;
      asked.set(hostname, n + 1);
      const entry = table[hostname];
      if (!entry) throw Object.assign(new Error(`stub DNS has no answer for ${hostname}`), { code: 'ENOTFOUND' });
      if ('sequence' in entry) return entry.sequence[Math.min(n, entry.sequence.length - 1)] ?? [];
      return entry;
    },
  };
}
