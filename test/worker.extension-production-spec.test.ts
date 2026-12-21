import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadExtensionSpecFromEnv, verifyProductionExtension } from '../src/worker/extension/production_spec.js';
import { computeExtensionId, computeTreeSha256 } from '../src/worker/extension/spec.js';
import { FIXTURE_DIR, FIXTURE_EXPECTED_ID, FIXTURE_TREE_SHA256, FIXTURE_VERSION, fixtureSpec } from './fixtures/extensions/cycle2-synthetic-constants.js';

const good = (): NodeJS.ProcessEnv => ({
  META_LISTER_EXTENSION_DIR: FIXTURE_DIR,
  META_LISTER_EXTENSION_ID: FIXTURE_EXPECTED_ID,
  META_LISTER_EXTENSION_VERSION: FIXTURE_VERSION,
  META_LISTER_EXTENSION_TREE_SHA256: FIXTURE_TREE_SHA256,
});

describe('loadExtensionSpecFromEnv', () => {
  it('returns null when nothing is set', () => {
    expect(loadExtensionSpecFromEnv({})).toBeNull();
    expect(loadExtensionSpecFromEnv({ META_LISTER_EXTENSION_DIR: '' })).toBeNull();
  });
  it('returns the spec when all four are valid', () => {
    expect(loadExtensionSpecFromEnv(good())).toEqual(fixtureSpec());
  });
  it('partial config throws EXTENSION_INVALID naming the missing variables but never a value', () => {
    const env = good();
    delete env['META_LISTER_EXTENSION_VERSION'];
    let err: unknown;
    try {
      loadExtensionSpecFromEnv(env);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'EXTENSION_INVALID' });
    const msg = (err as Error).message;
    expect(msg).toContain('META_LISTER_EXTENSION_VERSION');
    expect(msg).not.toContain(FIXTURE_EXPECTED_ID);
    expect(msg).not.toContain(FIXTURE_TREE_SHA256);
  });
  it.each([
    ['META_LISTER_EXTENSION_DIR', 'relative/dir'],
    ['META_LISTER_EXTENSION_ID', 'ABCDEFGHIJKLMNOPabcdefghijklmnop'],
    ['META_LISTER_EXTENSION_ID', 'abc'],
    ['META_LISTER_EXTENSION_TREE_SHA256', 'zz'.repeat(32)],
    ['META_LISTER_EXTENSION_TREE_SHA256', 'ab'],
    ['META_LISTER_EXTENSION_VERSION', 'one'],
  ])('rejects a malformed %s without echoing the value', (name, value) => {
    const env = { ...good(), [name]: value };
    let err: Error | undefined;
    try {
      loadExtensionSpecFromEnv(env);
    } catch (e) {
      err = e as Error;
    }
    expect(err).toMatchObject({ code: 'EXTENSION_INVALID' });
    expect(err!.message).not.toContain(value);
  });
});

describe('verifyProductionExtension', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  const mk = async (manifest: Record<string, unknown>) => {
    const d = await mkdtemp(path.join(tmpdir(), 'dreidas-prod-ext-'));
    dirs.push(d);
    await writeFile(path.join(d, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'x', ...manifest }));
    return d;
  };
  const fixtureKey = async () => (JSON.parse(await readFile(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8')) as { key: string }).key;
  const specFor = async (d: string, key: string, version: string) => ({
    dir: d,
    expectedId: computeExtensionId(key),
    expectedVersion: version,
    treeSha256: await computeTreeSha256(d),
  });

  it('accepts the committed fixture', async () => {
    await expect(verifyProductionExtension(fixtureSpec())).resolves.toBeUndefined();
  });
  it('accepts a temp tree with matching key, version and hash', async () => {
    const key = await fixtureKey();
    const d = await mk({ version: '1.2.3', key });
    await expect(verifyProductionExtension(await specFor(d, key, '1.2.3'))).resolves.toBeUndefined();
  });
  it('rejects a manifest without a key', async () => {
    const d = await mk({ version: '1.0.0' });
    await expect(
      verifyProductionExtension({ dir: d, expectedId: FIXTURE_EXPECTED_ID, expectedVersion: '1.0.0', treeSha256: await computeTreeSha256(d) }),
    ).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
  it('rejects a key that derives a different id', async () => {
    const key = await fixtureKey();
    const d = await mk({ version: '1.0.0', key });
    await expect(verifyProductionExtension({ ...(await specFor(d, key, '1.0.0')), expectedId: 'a'.repeat(32) })).rejects.toMatchObject({
      code: 'EXTENSION_NOT_LOADED',
    });
  });
  it('rejects a manifest version that differs from the expected version', async () => {
    const key = await fixtureKey();
    const d = await mk({ version: '1.0.0', key });
    await expect(verifyProductionExtension(await specFor(d, key, '2.0.0'))).rejects.toMatchObject({ code: 'EXTENSION_VERSION_MISMATCH' });
  });
  it('rejects a tree hash mismatch, a tampered tree and a missing directory', async () => {
    const key = await fixtureKey();
    const d = await mk({ version: '1.0.0', key });
    const spec = await specFor(d, key, '1.0.0');
    await expect(verifyProductionExtension({ ...spec, treeSha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
    await writeFile(path.join(d, 'extra.js'), 'x');
    await expect(verifyProductionExtension(spec)).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
    await expect(verifyProductionExtension({ ...spec, dir: path.join(d, 'nope') })).rejects.toMatchObject({ code: 'EXTENSION_INVALID' });
  });
});
