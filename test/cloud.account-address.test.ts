import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount } from '../src/cloud/services/accounts.js';
import { HttpError } from '../src/shared/http.js';
import { silentLogger } from '../src/shared/log.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

let t: TestCloud;
let server: CloudServer;
let token: string;
let deviceId: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const login = await fetch(`${server.url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
  });
  token = ((await login.json()) as { token: string }).token;
  deviceId = (await pairTestDevice(t)).device.deviceId;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const account = (platformBaseUrl: string | null, handle: string) => ({ deviceId, displayName: 'Sam Seller', platform: 'testmarket', platformBaseUrl, externalHandle: handle });

describe('createAccount and the testmarket web address rule', () => {
  it('refuses a live site, Meta included, before it writes a row', async () => {
    for (const [address, handle] of [['https://www.facebook.com/marketplace', 'refused.one'], ['https://example.com', 'refused.two']] as const) {
      const err = await createAccount(t.cloud, t.admin, account(address, handle)).catch((e: unknown) => e);
      expect(err, address).toBeInstanceOf(HttpError);
      expect(err, address).toMatchObject({ status: 400, code: 'TESTMARKET_ADDRESS_NOT_ALLOWED' });
      expect((err as Error).message).toMatch(/^a testmarket account's web address must be our own test app/);
    }
    const rows = await t.cloud.db.query("SELECT 1 FROM accounts WHERE external_handle IN ('refused.one', 'refused.two')");
    expect(rows).toEqual([]);
  });

  it('accepts this machine and a private network address, and still accepts no address at all', async () => {
    expect(await createAccount(t.cloud, t.admin, account('http://127.0.0.1:4100', 'ok.loopback'))).toMatchObject({ platform_base_url: 'http://127.0.0.1:4100' });
    expect(await createAccount(t.cloud, t.admin, account('http://192.168.1.20:4100', 'ok.private'))).toMatchObject({ platform_base_url: 'http://192.168.1.20:4100' });
    expect(await createAccount(t.cloud, t.admin, account(null, 'ok.none'))).toMatchObject({ platform_base_url: null });
  });
});

describe('POST /v1/admin/accounts and the testmarket web address rule', () => {
  async function post(platformBaseUrl: string, handle: string) {
    const res = await fetch(`${server.url}/v1/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ device_id: deviceId, display_name: 'Sam Seller', platform: 'testmarket', platform_base_url: platformBaseUrl, external_handle: handle }),
    });
    return { status: res.status, body: (await res.json()) as { error?: string; message?: string; platform_base_url?: string } };
  }

  it('answers 400 for a live site, naming the field and the rule', async () => {
    for (const address of ['https://www.facebook.com/marketplace', 'https://example.com']) {
      const r = await post(address, `http.refused.${address.length}`);
      expect(r.status, address).toBe(400);
      expect(r.body.error, address).toBe('INVALID_INPUT');
      expect(r.body.message, address).toMatch(/^platform_base_url: a testmarket account's web address must be our own test app/);
    }
  });

  it('answers 201 for this machine and for a private network address', async () => {
    expect(await post('http://127.0.0.1:4100', 'http.ok.loopback')).toMatchObject({ status: 201, body: { platform_base_url: 'http://127.0.0.1:4100' } });
    expect(await post('http://192.168.1.20:4100', 'http.ok.private')).toMatchObject({ status: 201, body: { platform_base_url: 'http://192.168.1.20:4100' } });
  });
});
