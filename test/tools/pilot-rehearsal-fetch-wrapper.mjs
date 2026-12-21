// TESTS ONLY (test/e2e.pilot-rehearsal.test.ts). Stands in for dist/cloud/inventory/fetch/index.js inside the cloud
// started by pilot-rehearsal-cloud-entry.mjs. Everything is the real compiled package; only createSafeFetcher adds a
// resolver that maps the reserved *.test names in TEST_FIXTURE_SITE_HOSTS to 127.0.0.1 (every other name: ENOTFOUND)
// and the test-only loopback token. The caller's other options (contact URL, politeness delays) are kept.
import { createSafeFetcher as createRealFetcher } from '../../dist/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../../dist/cloud/inventory/fetch/test-only.js';

export * from '../../dist/cloud/inventory/fetch/index.js';

const hosts = new Set(
  (process.env['TEST_FIXTURE_SITE_HOSTS'] ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);
for (const host of hosts) {
  if (!host.endsWith('.test')) throw new Error(`the rehearsal resolver maps only reserved *.test fixture names, not ${host}`);
}

async function fixtureResolver(hostname) {
  if (hosts.has(String(hostname).toLowerCase())) return ['127.0.0.1'];
  throw Object.assign(new Error(`the rehearsal resolves only its fixture sites, not ${hostname}`), { code: 'ENOTFOUND' });
}

export function createSafeFetcher(options) {
  return createRealFetcher({ ...options, resolver: fixtureResolver, allowLoopbackForTests: LOOPBACK_FOR_TESTS });
}
