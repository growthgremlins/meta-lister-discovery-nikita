import { chmod, cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyProductionExtension } from '../src/worker/extension/production_spec.js';
import { computeTreeSha256 } from '../src/worker/extension/spec.js';
import {
  MARKET_LISTER_BRIDGE_DIR,
  MARKET_LISTER_BRIDGE_TREE_SHA256,
  MARKET_LISTER_BRIDGE_VERSION,
  marketListerBridgeSpec,
  tightBridgeCopy,
} from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';

/** Fixture only: pins the vendored REAL bridge build (dreidas-market-lister 0c37f10). Proves nothing about Facebook. */
describe('vendored Market Lister bridge 1.4.3', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('tree hash equals the pin and the production verifier accepts it', async () => {
    expect(await computeTreeSha256(MARKET_LISTER_BRIDGE_DIR)).toBe(MARKET_LISTER_BRIDGE_TREE_SHA256);
    await expect(verifyProductionExtension(marketListerBridgeSpec())).resolves.toBeUndefined();
    const manifest = JSON.parse(await readFile(path.join(MARKET_LISTER_BRIDGE_DIR, 'manifest.json'), 'utf8')) as { version: string };
    expect(manifest.version).toBe(MARKET_LISTER_BRIDGE_VERSION);
  });

  it('a one-byte change in a temp copy fails with EXTENSION_INVALID', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'dreidas-ml-pin-'));
    dirs.push(d);
    await cp(MARKET_LISTER_BRIDGE_DIR, d, { recursive: true });
    await expect(verifyProductionExtension(marketListerBridgeSpec({ dir: d }))).resolves.toBeUndefined();
    const f = path.join(d, 'service-worker-loader.js');
    const bytes = await readFile(f);
    bytes[0] = bytes[0]! ^ 1;
    await writeFile(f, bytes);
    await expect(verifyProductionExtension(marketListerBridgeSpec({ dir: d }))).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });

  // G10 W2h: a checkout under umask 0002 is 0775/0664 and the worker's tree check refuses it, as it must. Tests that
  // launch through the supervisor use tightBridgeCopy instead; this pins both halves. POSIX modes only.
  it.skipIf(process.platform === 'win32')('a group-writable copy is refused; the 0755/0644 copy keeps the pin and passes', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'dreidas-ml-umask-'));
    dirs.push(d);
    const loose = path.join(d, 'loose');
    await cp(MARKET_LISTER_BRIDGE_DIR, loose, { recursive: true });
    const addGroupWrite = async (p: string): Promise<void> => {
      await chmod(p, ((await stat(p)).mode & 0o7777) | 0o020);
      if ((await stat(p)).isDirectory()) for (const e of await readdir(p)) await addGroupWrite(path.join(p, e));
    };
    await addGroupWrite(loose);
    await expect(verifyProductionExtension(marketListerBridgeSpec({ dir: loose }))).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });

    const tight = tightBridgeCopy(d, loose);
    expect(await computeTreeSha256(tight)).toBe(MARKET_LISTER_BRIDGE_TREE_SHA256);
    await expect(verifyProductionExtension(marketListerBridgeSpec({ dir: tight }))).resolves.toBeUndefined();
  });
});
