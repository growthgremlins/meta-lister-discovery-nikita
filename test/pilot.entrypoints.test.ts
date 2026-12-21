import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { cleanEnv, runEntry, startEntry, within } from './helpers/entrypoints.js';
import { httpsRequest, makePilotTls, type PilotTls } from './helpers/pilot-tls.js';

let tls: PilotTls;

beforeAll(async () => {
  tls = await makePilotTls('127.0.0.1');
});

const newDataDir = () => mkdtempSync(path.join(tmpdir(), 'meta-lister-cloud-'));
const cloudEnv = (dataDir: string, extra: Record<string, string> = {}) =>
  cleanEnv({ CLOUD_DATA_DIR: dataDir, CLOUD_HOST: '127.0.0.1', CLOUD_PORT: '0', ...extra });

describe('cloud entry point (src/cloud/main.ts)', () => {
  it('refuses plain HTTP on an address other machines can reach, before touching the database', async () => {
    const dataDir = newDataDir();
    await expect(runEntry('src/cloud/main.ts', cloudEnv(dataDir, { CLOUD_HOST: '0.0.0.0' }), [], 20_000)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringMatching(/Refusing to serve the device API over plain HTTP on 0\.0\.0\.0/),
    });
    expect(existsSync(path.join(dataDir, 'pglite'))).toBe(false);
  });

  it('refuses half a TLS pair', async () => {
    await expect(runEntry('src/cloud/main.ts', cloudEnv(newDataDir(), { CLOUD_TLS_CERT_FILE: tls.certFile }), [], 20_000)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringMatching(/CLOUD_TLS_CERT_FILE and CLOUD_TLS_KEY_FILE/),
    });
  });

  it('serves HTTPS, guards its data folder, and stops cleanly when the maintenance lock appears', async () => {
    const dataDir = newDataDir();
    const env = cloudEnv(dataDir, { CLOUD_TLS_CERT_FILE: tls.certFile, CLOUD_TLS_KEY_FILE: tls.keyFile });
    const cloud = await startEntry('src/cloud/main.ts', env, 'cloud listening');
    try {
      expect(cloud.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      expect(await httpsRequest(`${cloud.url}/healthz`, { caPem: tls.caPem })).toEqual({ status: 200, text: '{"ok":true}' });
      expect(readFileSync(path.join(dataDir, 'cloud.pid'), 'utf8').trim()).toBe(String(cloud.child.pid));

      // A second cloud on the same folder would corrupt the database, so it must refuse before opening it.
      await expect(runEntry('src/cloud/main.ts', env, [], 20_000)).rejects.toMatchObject({ code: 4, stderr: expect.stringMatching(/already using/) });

      writeFileSync(path.join(dataDir, 'maintenance.lock'), 'test');
      expect(await within(cloud.exited, 15_000, 'the cloud to stop')).toBe(0);
      expect(existsSync(path.join(dataDir, 'cloud.pid'))).toBe(false);
      expect(cloud.output()).toMatch(/"msg":"cloud stopping".*"reason":"maintenance lock"/);

      await expect(runEntry('src/cloud/main.ts', env, [], 20_000)).rejects.toMatchObject({ code: 3, stderr: expect.stringMatching(/maintenance\.lock exists/) });
      expect(existsSync(path.join(dataDir, 'cloud.pid'))).toBe(false);
    } finally {
      await cloud.stop();
    }
  }, 120_000);
});

describe('testmarket entry point (src/testmarket/main.ts)', () => {
  const base = { TESTMARKET_CONTROL_TOKEN: 'entrypoint-test-control-token', TESTMARKET_HOST: '127.0.0.1', TESTMARKET_PORT: '0' };

  it('serves HTTPS with TESTMARKET_TLS_* and plain HTTP without', async () => {
    const secure = await startEntry('src/testmarket/main.ts', cleanEnv({ ...base, TESTMARKET_TLS_CERT_FILE: tls.certFile, TESTMARKET_TLS_KEY_FILE: tls.keyFile }), 'testmarket listening');
    try {
      expect(secure.url).toMatch(/^https:/);
      expect((await httpsRequest(`${secure.url}/login`, { caPem: tls.caPem })).status).toBe(200);
    } finally {
      await secure.stop();
    }
    const plain = await startEntry('src/testmarket/main.ts', cleanEnv(base), 'testmarket listening');
    try {
      expect(plain.url).toMatch(/^http:/);
      expect((await fetch(`${plain.url}/login`)).status).toBe(200);
    } finally {
      await plain.stop();
    }
  }, 120_000);

  it('refuses half a TLS pair', async () => {
    await expect(runEntry('src/testmarket/main.ts', cleanEnv({ ...base, TESTMARKET_TLS_KEY_FILE: tls.keyFile }), [], 20_000)).rejects.toMatchObject({ code: 2 });
  });
});
