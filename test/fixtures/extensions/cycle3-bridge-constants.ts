import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionSpec } from '../../../src/worker/extension/spec.js';

/** Constants for the cycle3-bridge fixture (same key, so the same id as cycle2-synthetic; own version and tree hash). */
export const BRIDGE_FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cycle3-bridge');
export const BRIDGE_FIXTURE_EXPECTED_ID = 'bhgfjoiealcdlkkomjdebdoafockacpd';
export const BRIDGE_FIXTURE_VERSION = '0.0.4';
export const BRIDGE_FIXTURE_TREE_SHA256 = '86dfc2c4ae40997515502cfed62b6f207968fbe5bc7a14737b31e94fd09de4ca';

export const bridgeFixtureSpec = (over: Partial<ExtensionSpec> = {}): ExtensionSpec => ({
  dir: BRIDGE_FIXTURE_DIR,
  expectedId: BRIDGE_FIXTURE_EXPECTED_ID,
  expectedVersion: BRIDGE_FIXTURE_VERSION,
  treeSha256: BRIDGE_FIXTURE_TREE_SHA256,
  ...over,
});
