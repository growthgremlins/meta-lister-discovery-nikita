import { execFile } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createPairingCode } from '../src/cloud/services/devices.js';
import { isLoopbackHost, loadServerTls, sendJson, startHttpServer } from '../src/shared/http.js';
import { createTestmarketServer } from '../src/testmarket/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { forgeCertificate, httpsRequest, makePilotTls, opensslVerify, runPilotCa, type PilotTls } from './helpers/pilot-tls.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';

const execFileAsync = promisify(execFile);

describe('scripts/pilot-ca.sh', () => {
  it('creates a CA once and issues a server certificate for the LAN address', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-ca-'));
    const first = await runPilotCa(dir, '10.11.12.13', 'pilot-cloud.lan');
    const ca = new X509Certificate(first.caPem);
    const server = new X509Certificate(readFileSync(first.certFile));
    expect(ca.ca).toBe(true);
    expect(server.ca).toBe(false);
    expect(server.checkIssued(ca)).toBe(true);
    expect(server.verify(ca.publicKey)).toBe(true);
    expect(server.checkIP('10.11.12.13')).toBe('10.11.12.13');
    expect(server.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(server.checkHost('localhost')).toBe('localhost');
    expect(server.checkHost('pilot-cloud.lan')).toBe('pilot-cloud.lan');
    expect(server.checkIP('10.11.12.14')).toBeUndefined();
    expect(createPrivateKey(readFileSync(first.keyFile)).asymmetricKeyType).toBe('ec');
    expect(await opensslVerify(first.caCertFile, first.certFile)).toMatchObject({ ok: true });
    expect(first.stdout).toMatch(/Created pilot CA/);
    expect(first.stdout).not.toMatch(/PRIVATE KEY/);

    const second = await runPilotCa(dir, '10.11.12.13');
    expect(new X509Certificate(second.caPem).fingerprint256).toBe(ca.fingerprint256);
    expect(new X509Certificate(readFileSync(second.certFile)).serialNumber).not.toBe(server.serialNumber);
    expect(second.stdout).toMatch(/Keeping existing pilot CA/);
  });

  it('refuses an address that is not IPv4', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-ca-'));
    await expect(runPilotCa(dir, 'not-an-ip')).rejects.toMatchObject({ code: 2 });
  });

  it('refuses a public address or a public extra name before it makes any key', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-ca-'));
    await expect(runPilotCa(dir, '8.8.8.8')).rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/not a private network address/) });
    await expect(runPilotCa(dir, '192.168.1.50', 'example.com')).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringMatching(/must end in \.lan, \.internal or \.home\.arpa/),
    });
    expect(existsSync(path.join(dir, 'ca.key'))).toBe(false);
  });

  it('can only vouch for private addresses and names, even for someone who holds ca.key', async () => {
    const tls = await makePilotTls('192.168.1.50');
    for (const san of ['DNS:example.com', 'IP:8.8.8.8']) {
      const forged = await forgeCertificate(tls, san);
      const check = await opensslVerify(tls.caCertFile, forged.certFile);
      expect(check.ok, san).toBe(false);
      expect(check.output, san).toMatch(/permitted subtree violation/);
    }
  });
});

describe('HTTPS with the pilot certificate', () => {
  let tls: PilotTls;
  const hello = async (_req: IncomingMessage, res: ServerResponse) => sendJson(res, 200, { ok: true });

  beforeAll(async () => {
    tls = await makePilotTls('127.0.0.1');
  });

  it('serves HTTPS that a client trusting the pilot CA accepts', async () => {
    const server = await startHttpServer(hello, { tls: loadServerTls(tls.certFile, tls.keyFile) });
    try {
      expect(server.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      expect(await httpsRequest(`${server.url}/`, { caPem: tls.caPem })).toEqual({ status: 200, text: '{"ok":true}' });
    } finally {
      await server.close();
    }
  });

  it('is refused by a client that does not trust the pilot CA', async () => {
    const server = await startHttpServer(hello, { tls: loadServerTls(tls.certFile, tls.keyFile) });
    try {
      const failure = await fetch(`${server.url}/`).then(
        () => null,
        (err: unknown) => err as { cause?: { code?: string } },
      );
      expect(failure?.cause?.code).toMatch(/^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/);
    } finally {
      await server.close();
    }
  });

  it('is refused when the name the client asked for is not in the certificate', async () => {
    const server = await startHttpServer(hello, { tls: loadServerTls(tls.certFile, tls.keyFile) });
    try {
      await expect(httpsRequest(`${server.url}/`, { caPem: tls.caPem, servername: 'not-the-cloud.example' })).rejects.toMatchObject({
        code: 'ERR_TLS_CERT_ALTNAME_INVALID',
      });
    } finally {
      await server.close();
    }
  });

  it("is refused for a public name even when the pilot CA signed it (the CA's name limits)", async () => {
    const forged = await forgeCertificate(tls, 'DNS:example.com');
    const server = await startHttpServer(hello, { tls: loadServerTls(forged.certFile, forged.keyFile) });
    try {
      // Node has no name of its own for this OpenSSL check, so the code is UNSPECIFIED; the message names it.
      await expect(httpsRequest(`${server.url}/`, { caPem: tls.caPem, servername: 'example.com' })).rejects.toMatchObject({
        code: 'UNSPECIFIED',
        message: expect.stringMatching(/permitted subtree violation/),
      });
    } finally {
      await server.close();
    }
  });

  it('serves the cloud API and testmarket over HTTPS when given the pair', async () => {
    const t = await openTestCloud();
    const cloud = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, tls: loadServerTls(tls.certFile, tls.keyFile) });
    const tm = await createTestmarketServer({ controlToken: 'tls-test-control-token', tls: loadServerTls(tls.certFile, tls.keyFile) });
    try {
      expect(cloud.url).toMatch(/^https:/);
      expect(await httpsRequest(`${cloud.url}/healthz`, { caPem: tls.caPem })).toEqual({ status: 200, text: '{"ok":true}' });
      expect(tm.url).toMatch(/^https:/);
      expect((await httpsRequest(`${tm.url}/login`, { caPem: tls.caPem })).status).toBe(200);
    } finally {
      await tm.close();
      await cloud.close();
      await t.close();
    }
  });

  it('keeps plain HTTP when no pair is given', async () => {
    const server = await startHttpServer(hello);
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect((await fetch(`${server.url}/`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('loads a pair from files and rejects half a pair', () => {
    expect(loadServerTls(undefined, undefined)).toBeUndefined();
    expect(() => loadServerTls(tls.certFile, undefined)).toThrow(/both a certificate file and a key file/);
    expect(() => loadServerTls(undefined, tls.keyFile)).toThrow(/both a certificate file and a key file/);
    expect(loadServerTls(tls.certFile, tls.keyFile)!.cert.toString()).toMatch(/BEGIN CERTIFICATE/);
  });

  it('knows which bind addresses only this machine can reach', () => {
    expect(['127.0.0.1', '127.1.2.3', 'localhost', '::1'].map(isLoopbackHost)).toEqual([true, true, true, true]);
    expect(['0.0.0.0', '192.168.1.50', '::', '10.0.0.1', ''].map(isLoopbackHost)).toEqual([false, false, false, false, false]);
  });
});

describe('worker trust of the pilot CA (NODE_EXTRA_CA_CERTS, read once when node starts)', () => {
  let tls: PilotTls;
  let t: TestCloud;
  let cloud: CloudServer;

  beforeAll(async () => {
    tls = await makePilotTls('127.0.0.1');
    t = await openTestCloud();
    cloud = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, tls: loadServerTls(tls.certFile, tls.keyFile) });
  });

  afterAll(async () => {
    await cloud?.close();
    await t?.close();
  });

  const FETCH_ONCE = "fetch(process.argv[1]).then((r) => console.log('STATUS ' + r.status), (e) => console.log('ERROR ' + (e.cause && e.cause.code)))";
  const childFetch = async (url: string, extraCa?: string) => {
    const { stdout } = await execFileAsync(process.execPath, ['-e', FETCH_ONCE, url], { env: cleanEnv(extraCa ? { NODE_EXTRA_CA_CERTS: extraCa } : {}) });
    return stdout.trim();
  };

  it("lets Node's built-in fetch trust the pilot CA only when NODE_EXTRA_CA_CERTS names it", async () => {
    expect(await childFetch(`${cloud.url}/healthz`, tls.caCertFile)).toBe('STATUS 200');
    expect(await childFetch(`${cloud.url}/healthz`)).toMatch(/^ERROR (UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/);
  });

  // The worker's `ws` client (the remote sign-in stream) in a fresh process, like the fetch check above.
  const WS_ONCE = [
    "const { WebSocket } = await import('ws');",
    'const ws = new WebSocket(process.argv[1], { headers: { [process.argv[2]]: process.argv[3] } });',
    "ws.on('unexpected-response', (_req, res) => { console.log('HTTP ' + res.statusCode); process.exit(0); });",
    "ws.on('open', () => { console.log('OPEN'); process.exit(0); });",
    "ws.on('error', (e) => { console.log('ERROR ' + (e.code ?? e.message)); process.exit(0); });",
  ].join('\n');
  const childWs = async (url: string, extraCa?: string) => {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', WS_ONCE, url, PROTOCOL_HEADER, String(PROTOCOL_VERSION)], {
      env: cleanEnv(extraCa ? { NODE_EXTRA_CA_CERTS: extraCa } : {}),
    });
    return stdout.trim();
  };

  it("lets the sign-in stream's ws client trust the pilot CA only when NODE_EXTRA_CA_CERTS names it", async () => {
    const url = `${cloud.url.replace(/^https:/, 'wss:')}/v1/device/enrollments/enr_none/stream`;
    // Trusted: the handshake completes and the cloud answers the upgrade itself (401: this client has no device token).
    expect(await childWs(url, tls.caCertFile)).toBe('HTTP 401');
    expect(await childWs(url)).toMatch(/^ERROR (UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/);
  });

  it('pairs the real worker CLI over HTTPS and stores the https cloud URL', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'tls-box' });
    const dataDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-worker-'));
    await runEntry('src/worker/main.ts', cleanEnv({ NODE_EXTRA_CA_CERTS: tls.caCertFile }), ['pair', '--cloud', cloud.url, '--code', code, '--data-dir', dataDir, '--name', 'tls-box']);
    const identity = JSON.parse(readFileSync(path.join(dataDir, 'identity.json'), 'utf8')) as { cloud_url: string; device_id: string };
    expect(identity.cloud_url).toBe(cloud.url);
    expect(identity.cloud_url).toMatch(/^https:/);
    expect(identity.device_id).toMatch(/^dev_/);
  });

  it('cannot pair without the CA, and writes no identity', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'tls-box-2' });
    const dataDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-worker-'));
    await expect(runEntry('src/worker/main.ts', cleanEnv(), ['pair', '--cloud', cloud.url, '--code', code, '--data-dir', dataDir])).rejects.toMatchObject({ code: 1 });
    expect(existsSync(path.join(dataDir, 'identity.json'))).toBe(false);
  });
});
