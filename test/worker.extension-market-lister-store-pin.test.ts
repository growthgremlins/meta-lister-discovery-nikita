import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeExtensionId, computeTreeSha256, verifyExtensionTree } from '../src/worker/extension/spec.js';
import {
  MARKET_LISTER_STORE_DIR,
  MARKET_LISTER_STORE_TEST_ID,
  MARKET_LISTER_STORE_TREE_SHA256,
  MARKET_LISTER_STORE_VERSION,
  STORE_TEST_PUBLIC_KEY,
  keyedStoreCopy,
} from './fixtures/extensions/market-lister-store-1.3.0-constants.js';

/** Fixture only: pins the vendored ORIGINAL Store build (dreidas-market-lister 0d14a5c, 1.3.0). Proves nothing about Facebook. */
describe('vendored Market Lister Store 1.3.0', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('the vendored tree matches its pin and is the unmodified Store manifest (no key, side panel, no tabs permission)', async () => {
    expect(await computeTreeSha256(MARKET_LISTER_STORE_DIR)).toBe(MARKET_LISTER_STORE_TREE_SHA256);
    const m = JSON.parse(await readFile(path.join(MARKET_LISTER_STORE_DIR, 'manifest.json'), 'utf8')) as {
      version: string;
      key?: string;
      permissions: string[];
      side_panel: { default_path: string };
    };
    expect(m.version).toBe(MARKET_LISTER_STORE_VERSION);
    expect(m.key).toBeUndefined();
    expect(m.side_panel.default_path).toBe('src/panel/index.html');
    expect(m.permissions).toEqual(expect.arrayContaining(['sidePanel', 'storage', 'scripting']));
    expect(m.permissions).not.toContain('tabs');
  });

  it('the keyed test copy has the pinned id and hash and passes the worker tree check; a changed byte fails it', async () => {
    expect(computeExtensionId(STORE_TEST_PUBLIC_KEY)).toBe(MARKET_LISTER_STORE_TEST_ID);
    const d = await mkdtemp(path.join(tmpdir(), 'dreidas-store-pin-'));
    dirs.push(d);
    const spec = keyedStoreCopy(d);
    expect(await computeTreeSha256(spec.dir)).toBe(spec.treeSha256);
    await expect(verifyExtensionTree(spec)).resolves.toBeUndefined();
    const f = path.join(spec.dir, 'service-worker-loader.js');
    const bytes = await readFile(f);
    bytes[0] = bytes[0]! ^ 1;
    await writeFile(f, bytes);
    await expect(verifyExtensionTree(spec)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
});
