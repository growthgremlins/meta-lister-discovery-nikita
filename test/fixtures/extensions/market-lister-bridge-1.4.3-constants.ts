import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionSpec } from '../../../src/worker/extension/spec.js';
import { copyTreeWithModes } from './tight-copy.js';

/**
 * Constants for the REAL Market Lister bridge build, vendored byte-exact (folder is `-text` in .gitattributes; add no
 * file inside it, any extra file changes the tree hash).
 * Provenance: repo DREIDAS/dreidas-market-lister, commit 0c37f10c26d035b0133021011bfcd05f2b7538cc, CI run 43864237834.
 * The service-worker bundle embeds the Supabase project's public anon key: never print or log it.
 */
export const MARKET_LISTER_BRIDGE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'market-lister-bridge-1.4.3');
export const MARKET_LISTER_BRIDGE_EXPECTED_ID = 'hjioofifbjbeieneiaebbfglmjfahlio';
export const MARKET_LISTER_BRIDGE_VERSION = '1.4.3';
export const MARKET_LISTER_BRIDGE_TREE_SHA256 = '016ff3c79806124ecd45f044467461276d28f451b428412e92aecf61a0f02f87';

export const marketListerBridgeSpec = (over: Partial<ExtensionSpec> = {}): ExtensionSpec => ({
  dir: MARKET_LISTER_BRIDGE_DIR,
  expectedId: MARKET_LISTER_BRIDGE_EXPECTED_ID,
  expectedVersion: MARKET_LISTER_BRIDGE_VERSION,
  treeSha256: MARKET_LISTER_BRIDGE_TREE_SHA256,
  ...over,
});

/**
 * The vendored tree (or `from`) copied to `<parent>/market-lister-bridge-1.4.3` with explicit 0755/0644 modes, for every
 * test that verifies or launches it, so the result does not depend on the checkout's umask (G10 W2h; see
 * copyTreeWithModes). Same tree hash and id. Returns the copy's directory; the caller removes `parent`.
 */
export function tightBridgeCopy(parent: string, from: string = MARKET_LISTER_BRIDGE_DIR): string {
  const dir = path.join(parent, 'market-lister-bridge-1.4.3');
  copyTreeWithModes(from, dir);
  return dir;
}
