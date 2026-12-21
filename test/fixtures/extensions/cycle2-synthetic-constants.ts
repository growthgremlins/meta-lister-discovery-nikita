import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionSpec } from '../../../src/worker/extension/spec.js';
import { copyTreeWithModes } from './tight-copy.js';

/**
 * Constants for the committed synthetic fixture. expectedId is derived from the base64 SPKI public key in the manifest
 * (sha256 of DER, first 32 hex chars mapped 0-f to a-p). treeSha256 covers every regular file under the fixture
 * directory (hidden files included), sorted by POSIX relative path: sha256 of `<path> NUL <byte length> NUL <bytes> NUL`
 * per file; empty directories, modes and timestamps are excluded (see computeTreeSha256). Any edit to a fixture file
 * changes the hash; recompute it with computeTreeSha256 (the extension-bridge test prints the actual value on mismatch).
 */
export const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cycle2-synthetic');
export const FIXTURE_EXPECTED_ID = 'bhgfjoiealcdlkkomjdebdoafockacpd';
export const FIXTURE_VERSION = '0.0.1';
export const FIXTURE_TREE_SHA256 = '4a2c4e4ae1e7db91f508801b4308be4157287b0477cc88dc22369c877added41';

export const fixtureSpec = (over: Partial<ExtensionSpec> = {}): ExtensionSpec => ({
  dir: FIXTURE_DIR,
  expectedId: FIXTURE_EXPECTED_ID,
  expectedVersion: FIXTURE_VERSION,
  treeSha256: FIXTURE_TREE_SHA256,
  ...over,
});

/**
 * A private copy of the committed fixture with explicit modes: directories 0755, files 0644. A git checkout takes its
 * modes from the umask; the G10 test user's 0002 gives 0775/0664 (W2d, 2026-11-16), and the extension tree check rightly
 * rejects group-writable entries. Tests that verify or launch the fixture use this copy, so they do not depend on the
 * checkout's umask. Modes are not hashed and the id comes from the manifest key, so the copy has the committed
 * fixture's tree hash and id. The caller removes it with `remove()`.
 */
export function tightFixtureCopy(): { dir: string; remove: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'dreidas-fixture-'));
  const dir = path.join(root, 'cycle2-synthetic');
  copyTreeWithModes(FIXTURE_DIR, dir);
  return { dir, remove: () => rmSync(root, { recursive: true, force: true }) };
}
