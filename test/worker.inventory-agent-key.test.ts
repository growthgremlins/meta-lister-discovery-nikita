import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { generateEd25519, verifyB64 } from '../src/shared/crypto.js';
import { AgentKeyRequestSchema, INVENTORY_ROUTES } from '../src/shared/inventory-protocol.js';
import { PROTOCOL_HEADER } from '../src/shared/protocol.js';
import { deviceAuthText } from '../src/shared/signing.js';
import { CloudClient, CloudError } from '../src/worker/cloud-client.js';
import type { DeviceIdentity } from '../src/worker/identity.js';
import {
  AGENT_KEY_CHECK_MS,
  AGENT_KEY_EARLY_CHECKS_MS,
  AGENT_KEY_RESEND_MS,
  AGENT_PUB_MAX_BYTES,
  AgentKeyFileError,
  agentPubFileFromEnvironment,
  DEFAULT_AGENT_PUB_FILE,
  InventoryAgentKeyRegistrar,
  readAgentPublicKey,
} from '../src/worker/inventory_agent_key.js';

// The worker registers the inventory agent's public key (docs/ops/INVENTORY_BOX_COLLECTION.md). The key file is written
// by another system user, so it is read as untrusted input. The cloud here is a loopback stand-in; nothing else is
// contacted.

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-agent-key-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ed25519Pem = () => generateEd25519().publicKeyPem;
let n = 0;
const file = (content: string | Buffer) => {
  const f = path.join(dir, `agent-${n++}.pub`);
  writeFileSync(f, content);
  return f;
};
const refusal = (f: string): string => {
  try {
    readAgentPublicKey(f);
  } catch (err) {
    expect(err).toBeInstanceOf(AgentKeyFileError);
    return (err as AgentKeyFileError).code;
  }
  throw new Error('the file was accepted');
};

describe('reading the agent key file', () => {
  it('returns the Ed25519 public key as canonical PEM, whatever spacing the file has', () => {
    const pem = ed25519Pem();
    expect(readAgentPublicKey(file(pem))).toBe(pem);
    expect(readAgentPublicKey(file(`\n\n${pem.replace(/\n/g, '\r\n')}\n\n`))).toBe(pem);
    expect(AgentKeyRequestSchema.safeParse({ public_key_pem: pem }).success).toBe(true);
  });

  it('a missing file is not an error (a box without the agent)', () => {
    expect(readAgentPublicKey(path.join(dir, 'no-such-file.pub'))).toBeNull();
  });

  it('refuses a folder, a file over 4 KiB, text that is no key, another key type and a private key', () => {
    const folder = path.join(dir, 'a-folder.pub');
    mkdirSync(folder);
    expect(['NOT_A_REGULAR_FILE', 'UNREADABLE']).toContain(refusal(folder)); // Windows cannot open a folder at all
    const pem = ed25519Pem();
    expect(refusal(file(`${pem}${'#'.repeat(AGENT_PUB_MAX_BYTES)}`))).toBe('TOO_LARGE');
    expect(refusal(file('not a key\n'))).toBe('NOT_AN_ED25519_PUBLIC_KEY');
    expect(refusal(file(''))).toBe('NOT_AN_ED25519_PUBLIC_KEY');
    expect(refusal(file('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n'))).toBe('NOT_AN_ED25519_PUBLIC_KEY');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(refusal(file(rsa))).toBe('NOT_AN_ED25519_PUBLIC_KEY');
    const x25519 = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(refusal(file(x25519))).toBe('NOT_AN_ED25519_PUBLIC_KEY');
    // The private half would parse (Node derives the public key from it): it is never taken, and never echoed.
    const secret = generateEd25519().privateKeyPem;
    const err = (() => {
      try {
        readAgentPublicKey(file(secret));
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    expect(err?.message).toBe('NOT_AN_ED25519_PUBLIC_KEY');
  });

  it.skipIf(process.platform === 'win32')('never follows a symlink, also one that points at a good key', () => {
    const target = file(ed25519Pem());
    const link = path.join(dir, 'link.pub');
    symlinkSync(target, link);
    expect(refusal(link)).toBe('SYMLINK');
    const dangling = path.join(dir, 'dangling.pub');
    symlinkSync(path.join(dir, 'nowhere'), dangling);
    expect(refusal(dangling)).toBe('SYMLINK');
  });

  it('the file comes from META_LISTER_INVENTORY_AGENT_PUB, else the agent state folder', () => {
    expect(DEFAULT_AGENT_PUB_FILE).toBe('/var/lib/meta-lister-inventory/agent.pub');
    expect(agentPubFileFromEnvironment({})).toBe(DEFAULT_AGENT_PUB_FILE);
    expect(agentPubFileFromEnvironment({ META_LISTER_INVENTORY_AGENT_PUB: '' })).toBe(DEFAULT_AGENT_PUB_FILE);
    expect(agentPubFileFromEnvironment({ META_LISTER_INVENTORY_AGENT_PUB: '/srv/agent.pub' })).toBe('/srv/agent.pub');
  });
});

describe('registering the key', () => {
  interface Fake {
    sent: string[];
    logs: { level: string; msg: string; fields: Record<string, unknown> }[];
    now: number;
    fail: unknown;
    registrar: InventoryAgentKeyRegistrar;
  }
  function fake(f: string): Fake {
    const state: Fake = { sent: [], logs: [], now: 1_000_000, fail: undefined, registrar: undefined as never };
    const logger = { log: (level: string, msg: string, fields: Record<string, unknown> = {}) => void state.logs.push({ level, msg, fields }), child: () => logger };
    state.registrar = new InventoryAgentKeyRegistrar({
      file: f,
      client: {
        registerInventoryAgentKey: async (pem) => {
          if (state.fail) throw state.fail;
          state.sent.push(pem);
        },
      },
      logger: logger as never,
      now: () => state.now,
    });
    return state;
  }
  const MIN = 60_000;

  it('a missing file logs one debug line, then nothing, and sends nothing', async () => {
    const f = fake(path.join(dir, 'absent.pub'));
    for (let i = 0; i < 4; i++) expect(await f.registrar.check()).toBe('MISSING');
    expect(f.sent).toEqual([]);
    expect(f.logs.map((l) => l.level)).toEqual(['debug']);
  });

  it('sends the key, then leaves an accepted, unchanged key alone for an hour', async () => {
    const pem = ed25519Pem();
    const f = fake(file(pem));
    expect(await f.registrar.check()).toBe('SENT');
    for (let i = 1; i <= 5; i++) {
      f.now += 10 * MIN;
      expect(await f.registrar.check()).toBe('UNCHANGED');
    }
    expect(f.sent).toEqual([pem]);
    f.now += 10 * MIN; // one hour after it was accepted
    expect(f.now - 1_000_000).toBe(AGENT_KEY_RESEND_MS);
    expect(await f.registrar.check()).toBe('SENT');
    expect(f.sent).toEqual([pem, pem]);
    expect(f.logs.filter((l) => l.msg === 'inventory agent key registered')).toHaveLength(1);
  });

  it('a new key in the file is sent at the next check, not an hour later', async () => {
    const first = ed25519Pem();
    const keyFile = file(first);
    const f = fake(keyFile);
    await f.registrar.check();
    const second = ed25519Pem();
    writeFileSync(keyFile, second);
    f.now += 10 * MIN;
    expect(await f.registrar.check()).toBe('SENT');
    expect(f.sent).toEqual([first, second]);
  });

  it('a 404 from an older cloud is quiet, and the key is offered again later', async () => {
    const pem = ed25519Pem();
    const f = fake(file(pem));
    f.fail = new CloudError(404, 'NOT_FOUND');
    for (let i = 0; i < 3; i++) expect(await f.registrar.check()).toBe('CLOUD_TOO_OLD');
    expect(f.logs.filter((l) => l.level !== 'debug')).toEqual([]);
    expect(f.logs).toHaveLength(1);
    f.fail = undefined; // the cloud was upgraded
    expect(await f.registrar.check()).toBe('SENT');
    expect(f.sent).toEqual([pem]);
  });

  it('logs each distinct error once and keeps trying; nothing is ever thrown', async () => {
    const pem = ed25519Pem();
    const keyFile = file('garbage');
    const f = fake(keyFile);
    for (let i = 0; i < 3; i++) expect(await f.registrar.check()).toBe('ERROR');
    writeFileSync(keyFile, pem);
    f.fail = new CloudError(500, 'INTERNAL');
    for (let i = 0; i < 3; i++) expect(await f.registrar.check()).toBe('ERROR');
    f.fail = new TypeError('fetch failed');
    for (let i = 0; i < 3; i++) expect(await f.registrar.check()).toBe('ERROR');
    f.fail = new CloudError(500, 'INTERNAL');
    expect(await f.registrar.check()).toBe('ERROR');
    expect(f.logs.filter((l) => l.level === 'warn').map((l) => l.fields['error'])).toEqual(['file: NOT_AN_ED25519_PUBLIC_KEY', 'cloud: 500 INTERNAL', 'network: TypeError']);
    f.fail = undefined;
    expect(await f.registrar.check()).toBe('SENT');
    // What was logged never holds the file's content.
    expect(JSON.stringify(f.logs)).not.toContain('garbage');
  });

  it('start() checks at once and again on its timer; stop() ends it', async () => {
    const pem = ed25519Pem();
    const keyFile = path.join(dir, 'late.pub');
    const f = fake(keyFile);
    f.registrar.start(20, []);
    f.registrar.start(20, []); // a second start does not add a second timer
    await new Promise((r) => setTimeout(r, 30));
    expect(f.sent).toEqual([]);
    writeFileSync(keyFile, pem); // the agent started after the worker
    await expect.poll(() => f.sent.length, { timeout: 2000 }).toBe(1);
    f.registrar.stop();
    expect(f.sent).toEqual([pem]);
  });

  it('a box whose agent starts just after the worker does not wait ten minutes: early looks until a key is accepted', async () => {
    expect(AGENT_KEY_EARLY_CHECKS_MS.every((ms) => ms < AGENT_KEY_CHECK_MS)).toBe(true);
    const pem = ed25519Pem();
    const keyFile = path.join(dir, 'early.pub');
    const f = fake(keyFile);
    let reads = 0;
    const counting = new InventoryAgentKeyRegistrar({
      file: keyFile,
      client: { registerInventoryAgentKey: async (p) => void f.sent.push(p) },
      logger: { log: () => undefined, child: () => undefined } as never,
      read: (file) => {
        reads += 1;
        return readAgentPublicKey(file);
      },
    });
    counting.start(60_000, [40, 400, 700, 1000]);
    await new Promise((r) => setTimeout(r, 100)); // the start look and the first early look found nothing
    expect(f.sent).toEqual([]);
    writeFileSync(keyFile, pem);
    await expect.poll(() => f.sent.length, { timeout: 3000 }).toBe(1);
    const after = reads;
    await new Promise((r) => setTimeout(r, 1100)); // the remaining early looks are skipped once a key is accepted
    expect(reads).toBe(after);
    counting.stop();
    expect(f.sent).toEqual([pem]);
  });
});

describe('CloudClient.registerInventoryAgentKey (loopback cloud)', () => {
  let server: Server;
  let url: string;
  let agentRoute: 'ok' | 'missing' = 'ok';
  const keys = generateEd25519();
  const seen: { path: string; auth: string | undefined; protocol: string | undefined; body: unknown }[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body: unknown = raw ? JSON.parse(raw) : undefined;
        const send = (status: number, json: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(json));
        };
        if (req.url === '/v1/device/auth/challenge') return send(200, { nonce: 'nonce-0123456789abcdef' });
        if (req.url === '/v1/device/auth/token') {
          const b = body as { device_id: string; nonce: string; signature: string };
          if (!verifyB64(keys.publicKeyPem, deviceAuthText(b.device_id, b.nonce), b.signature)) return send(401, { error: 'BAD_SIGNATURE' });
          return send(200, { token: 'device-token-1', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
        }
        seen.push({ path: req.url ?? '', auth: req.headers['authorization'], protocol: req.headers[PROTOCOL_HEADER.toLowerCase()] as string | undefined, body });
        if (req.url === INVENTORY_ROUTES.agentKey && agentRoute === 'ok') return send(200, { ok: true });
        return send(404, { error: 'NOT_FOUND' });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  afterEach(() => {
    seen.length = 0;
    agentRoute = 'ok';
  });
  const identity = (): DeviceIdentity => ({
    device_id: 'dev_1',
    tenant_id: 'ten_1',
    dealership_id: 'dlr_1',
    cloud_url: url,
    private_key_pem: keys.privateKeyPem,
    public_key_pem: keys.publicKeyPem,
    cloud_signing_public_key_pem: keys.publicKeyPem,
    protocol_version: 1,
    paired_at: new Date().toISOString(),
  });

  it("posts { public_key_pem } to the agent-key route with the worker's own device token", async () => {
    const pem = ed25519Pem();
    await new CloudClient(identity()).registerInventoryAgentKey(pem);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: '/v1/device/inventory/agent-key', auth: 'Bearer device-token-1', body: { public_key_pem: pem } });
    expect(seen[0]?.protocol).toBeDefined();
    expect(AgentKeyRequestSchema.safeParse(seen[0]?.body).success).toBe(true);
  });

  it('end to end with the registrar: the file is read, sent once, and a cloud without the route stays quiet', async () => {
    const pem = ed25519Pem();
    const logs: string[] = [];
    const logger = { log: (level: string, msg: string) => void logs.push(`${level} ${msg}`), child: () => logger };
    const registrar = new InventoryAgentKeyRegistrar({ file: file(pem), client: new CloudClient(identity()), logger: logger as never });
    expect(await registrar.check()).toBe('SENT');
    expect(await registrar.check()).toBe('UNCHANGED');
    expect(seen.map((s) => s.body)).toEqual([{ public_key_pem: pem }]);

    agentRoute = 'missing';
    const old = new InventoryAgentKeyRegistrar({ file: file(pem), client: new CloudClient(identity()), logger: logger as never });
    expect(await old.check()).toBe('CLOUD_TOO_OLD');
    expect(logs.filter((l) => l.startsWith('warn') || l.startsWith('error'))).toEqual([]);
  });
});
