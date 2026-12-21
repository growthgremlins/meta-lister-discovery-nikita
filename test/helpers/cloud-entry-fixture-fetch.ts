import { fixtureResolver } from '../../scripts/staging/lib.js';
import { createSafeFetcher as createRealFetcher, type SafeFetcher, type SafeFetcherOptions } from '../../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../../src/cloud/inventory/fetch/test-only.js';

// TESTS ONLY: stands in for src/cloud/inventory/fetch/index.ts inside a cloud started by
// test/helpers/cloud-entry-with-fixture-sites.ts. Everything is the real package; only createSafeFetcher adds the
// fixture resolver (reserved *.test names from TEST_FIXTURE_SITE_HOSTS to 127.0.0.1, every other name ENOTFOUND) and
// the test-only loopback token. The caller's other options (contact URL, politeness) are kept.
export * from '../../src/cloud/inventory/fetch/index.js';

const hosts = (process.env['TEST_FIXTURE_SITE_HOSTS'] ?? '').split(',').filter(Boolean);

export function createSafeFetcher(options: SafeFetcherOptions): SafeFetcher {
  return createRealFetcher({ ...options, resolver: fixtureResolver(hosts), allowLoopbackForTests: LOOPBACK_FOR_TESTS });
}
