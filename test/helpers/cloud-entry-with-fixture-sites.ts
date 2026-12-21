import { register } from 'node:module';

// TESTS ONLY: runs the real cloud entry point (src/cloud/main.ts, unchanged) in this process with one difference: its
// inventory fetcher reaches the fixture dealer sites named in TEST_FIXTURE_SITE_HOSTS on 127.0.0.1 (see
// cloud-entry-fixture-fetch.mjs). Started by test/pilot.cloud-entry.test.ts as `node --import tsx <this file>`.
register('./cloud-entry-fixture-fetch.mjs', import.meta.url);
await import('../../src/cloud/main.js');
