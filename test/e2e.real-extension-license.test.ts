import { X509Certificate, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExtensionBridgeProvider, ExtensionNotReadyError } from '../src/worker/extension/provider.js';
import { extensionLaunchArgs } from '../src/worker/extension/spec.js';
import { createInspectionScope } from '../src/worker/operator/scopes.js';
import { MARKET_LISTER_BRIDGE_EXPECTED_ID, marketListerBridgeSpec } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import {
  FAKE_CONTEXT_OPTIONS,
  LICENSE_FIXTURE_KEY,
  fakeLaunchArgsWithLicense,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';

/**
 * TEST FIXTURE only: the REAL vendored Market Lister bridge 1.4.3 in headless Chromium, its license check answered by the
 * fake Supabase. Proves nothing about the real license service or Facebook. No request header is ever printed here.
 */
let root = '';
let fake: FakeFacebook;
let context: BrowserContext;
const foreign: string[] = [];
const misrouted: string[] = [];

const spec = marketListerBridgeSpec();
const provider = createExtensionBridgeProvider({ contextFor: async () => context, spec });

async function outcome(): Promise<{ ready: true } | { ready: false; code: string; final: boolean }> {
  try {
    const bridge = await provider('acct');
    const state = ((await bridge.request(createInspectionScope(), 'key.status', {})).body as { state?: string } | null)?.state;
    return state === 'valid' ? { ready: true } : { ready: false, code: `state:${String(state)}`, final: false };
  } catch (err) {
    if (err instanceof ExtensionNotReadyError) return { ready: false, code: err.code, final: err.final };
    throw err;
  }
}

async function activate(key: string): Promise<void> {
  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${MARKET_LISTER_BRIDGE_EXPECTED_ID}/src/bridge/activate.html`);
    await page.locator('#key').fill(key);
    const submit = page.locator('#activate-form button[type=submit], #activate-form button').first();
    await submit.waitFor({ state: 'visible' });
    await page.waitForFunction(() => !(document.querySelector('#activate-form button') as HTMLButtonElement | null)?.disabled);
    await submit.click();
    // The real page writes its verdict once the stored key has been checked ('Checking...' while it runs).
    await page.waitForFunction(() => {
      const text = document.getElementById('verdict')?.textContent ?? '';
      return text !== '' && text !== 'Checking...';
    }, undefined, { timeout: 30_000 });
  } finally {
    await page.close();
  }
}

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'meta-lister-ext-license-'));
  fake = await startFakeFacebook();
  const spki = createHash('sha256')
    .update(new X509Certificate(fake.certPem).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
    headless: true,
    channel: 'chromium',
    args: [...fakeLaunchArgsWithLicense(fake), `--ignore-certificate-errors-spki-list=${spki}`, ...extensionLaunchArgs(spec)],
    ...FAKE_CONTEXT_OPTIONS,
  });
  // Not mapFakeFacebook: its catch-all route would abort the extension's own chrome-extension:// pages. The host resolver rules already stop every other host name.
  context.on('request', (r) => {
    const u = new URL(r.url());
    if (!['chrome-extension:', 'data:', 'about:'].includes(u.protocol) && u.origin !== 'https://www.facebook.com' && u.hostname !== '127.0.0.1' && u.hostname !== 'example-project-ref.supabase.co') foreign.push(u.origin);
  });
  // A mapped host name proves nothing if a proxy resolved it: every network answer must come from the fake's own port.
  context.on('response', (r) => {
    const u = new URL(r.url());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    void r.serverAddr().then((addr) => {
      if (addr && addr.port !== fake.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
    }).catch(() => undefined);
  });
}, 90_000);

afterAll(async () => {
  await context?.close();
  await fake?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('the real bridge extension against the fake license host', () => {
  it('before activation the key is absent (final)', async () => {
    expect(await outcome()).toEqual({ ready: false, code: 'KEY_ABSENT', final: true });
    expect(fake.license.calls).toBe(0);
  }, 60_000);

  it('the fixture key typed into the real activate page makes the key valid', async () => {
    await activate(LICENSE_FIXTURE_KEY);
    expect(await outcome()).toEqual({ ready: true });
    expect(fake.license.calls).toBeGreaterThanOrEqual(1);
    expect(fake.license.keyInBody).toBe(true);
    expect(fake.license.keyInUrl).toBe(false);
  }, 60_000);

  it('a wrong key is KEY_INVALID', async () => {
    await activate('wrong-key-fixture');
    expect(await outcome()).toEqual({ ready: false, code: 'KEY_INVALID', final: true });
  }, 60_000);

  it('a revoked key is KEY_REVOKED', async () => {
    fake.license.revoked.add(LICENSE_FIXTURE_KEY);
    try {
      await activate(LICENSE_FIXTURE_KEY);
      expect(await outcome()).toEqual({ ready: false, code: 'KEY_REVOKED', final: true });
    } finally {
      fake.license.revoked.clear();
    }
  }, 60_000);

  it('a failing license host is KEY_CHECK_ERROR (not final)', async () => {
    await activate(LICENSE_FIXTURE_KEY);
    fake.license.mode = 'error500';
    try {
      expect(await outcome()).toEqual({ ready: false, code: 'KEY_CHECK_ERROR', final: false });
    } finally {
      fake.license.mode = 'ok';
    }
  }, 60_000);

  it('nothing reached any host other than the fake', () => {
    expect(fake.outsideHits).toEqual([]);
    expect(foreign).toEqual([]);
    expect(misrouted).toEqual([]);
  });
});
