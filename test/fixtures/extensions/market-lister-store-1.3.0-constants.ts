import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionSpec } from '../../../src/worker/extension/spec.js';
import { keyedStoreManifest } from '../../../ops/release/release-blocks.js';
import { copyTreeWithModes } from './tight-copy.js';

/**
 * Constants for the ORIGINAL Dreidas Market Lister Store build (owner decision D35: the G10 operator drives this build
 * through its own side panel), vendored byte-exact (folder is `-text` in .gitattributes; add no file inside it, any extra
 * file changes the tree hash).
 * Provenance: repo DREIDAS/dreidas-market-lister, commit 0d14a5c1dbcaf212c30db0a244e5192e839cb1db (Store 1.3.0), local
 * `npm run build` of that commit. The service-worker bundle embeds the Supabase project's public anon key: never print
 * or log it.
 *
 * The Store manifest has no `key`, so an unpacked load would get a path-derived ID. Tests load a copy whose manifest
 * carries STORE_TEST_PUBLIC_KEY, a test-owned RSA public key generated for this fixture (its private key was discarded;
 * nothing signs with it). The copy's hash is pinned as MARKET_LISTER_STORE_KEYED_TREE_SHA256.
 */
export const MARKET_LISTER_STORE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'market-lister-store-1.3.0');
export const MARKET_LISTER_STORE_VERSION = '1.3.0';
/** computeTreeSha256 of the vendored folder as committed. */
export const MARKET_LISTER_STORE_TREE_SHA256 = 'f47d8f21c574deb40abcc9e817f295f60a02cb091c1622787593d26180cfc893';
export const STORE_TEST_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxm5Hl8b5zt77TBUjcG1k2rJTXLsDUOtcIkKUtV/pJyKgdHnfx9mnwMUyC7b0WX7riIfXMFfsfNV8jy8Qr/hHihG3/DcjcZHO0hMuitngeDQ66gjgLembYsKWJiJIS3fViXZ9Cbvd/jl8Oi2Iuj/JeTAhz9XgRwyTwVIgX2Dh6SjOwWwrkXNN0ogQqxTy8VSAJh1Ox7O+rlv+gGjsjpAzoupjAGwmI0JJD5M/o7U6lxrRDWVq+/LqN+DoDRAw0PPv27fN9dDsJDXF/fOFOpiCqu/R2UHNZMU4Zz+5Kpb8Wokc42TWQQMSgF/bFdNnDCy2y2aL63nPWODj2qu7dfs7uQIDAQAB';
/** computeExtensionId(STORE_TEST_PUBLIC_KEY) */
export const MARKET_LISTER_STORE_TEST_ID = 'cllkpjlgbheccpfjmkpiifeojoahebpi';
/** computeTreeSha256 of keyedStoreCopy's output. */
export const MARKET_LISTER_STORE_KEYED_TREE_SHA256 = 'dd599544d53b905a51d2bd0629fcb2390ef0f130d1b7a3f165443b431d60ecf9';

/** The manifest bytes keyedStoreCopy writes: the release tool's keyedStoreManifest, with the test key by default. */
export function keyedManifest(raw: string, key: string = STORE_TEST_PUBLIC_KEY): string {
  return keyedStoreManifest(raw, key);
}

/**
 * The vendored tree copied to `<parent>/market-lister-store-1.3.0` with explicit 0755/0644 modes (umask-proof, see
 * copyTreeWithModes) and the test key added to its manifest. Returns the spec for the copy; the caller removes `parent`.
 */
export function keyedStoreCopy(parent: string, over: Partial<ExtensionSpec> = {}): ExtensionSpec {
  const dir = path.join(parent, 'market-lister-store-1.3.0');
  copyTreeWithModes(MARKET_LISTER_STORE_DIR, dir);
  const manifest = path.join(dir, 'manifest.json');
  writeFileSync(manifest, keyedManifest(readFileSync(manifest, 'utf8')), { mode: 0o644 });
  return {
    dir,
    expectedId: MARKET_LISTER_STORE_TEST_ID,
    expectedVersion: MARKET_LISTER_STORE_VERSION,
    treeSha256: MARKET_LISTER_STORE_KEYED_TREE_SHA256,
    ...over,
  };
}
