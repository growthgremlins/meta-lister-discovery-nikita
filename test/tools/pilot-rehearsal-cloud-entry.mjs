import { register } from 'node:module';

// TESTS ONLY (test/e2e.pilot-rehearsal.test.ts). Runs the COMPILED cloud entry point (dist/cloud/main.js, unchanged,
// from `npm run build`) in this process with exactly one difference: the inventory fetcher can reach the fixture dealer
// sites named in TEST_FIXTURE_SITE_HOSTS (reserved *.test names only) on 127.0.0.1. Production has no switch for that:
// no setting or environment variable opens loopback in a cloud started the normal way, and the fixture dealer sites
// only exist on loopback. This is the dist twin of test/helpers/cloud-entry-with-fixture-sites.ts; it is plain
// JavaScript so the cloud process never loads tsx. Started as `node <this file>`.
register('./pilot-rehearsal-fetch-hook.mjs', import.meta.url);
await import('../../dist/cloud/main.js');
