import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { InventoryAgent, type AgentFetcher } from '../src/inventory-agent/agent.js';
import { AgentCloudClient, AuthRefused } from '../src/inventory-agent/cloud.js';
import { ConfigError, loadConfig } from '../src/inventory-agent/config.js';
import { PageFetcher } from '../src/inventory-agent/fetcher.js';
import { loadOrCreateAgentKey, PRIVATE_KEY_FILE, PUBLIC_KEY_FILE } from '../src/inventory-agent/identity.js';
import { parseMemAvailableMib, readTreeResidentMib } from '../src/inventory-agent/memory.js';
import { AGENT_TEST_LOOPBACK } from '../src/inventory-agent/for-tests.js';
import { readReleaseVersion } from '../src/inventory-agent/version.js';
import { isEd25519PublicKeyPem, verifyB64 } from '../src/shared/crypto.js';
import { AgentKeyRequestSchema, agentChallengeText, INVENTORY_AGENT_CAPABILITY, type FetchRequest, type FetchResultBody } from '../src/shared/inventory-protocol.js';
import { createLogger } from '../src/shared/log.js';
import { startFakeCloud, type FakeCloud } from './fixtures/inventory-agent/fake-cloud.js';
import { PAGE_BODY, startFixtureSite } from './fixtures/inventory-agent/site.js';

/*
 * The agent around the fetcher: settings, its own key, the cloud client and the poll loop, against an in-process
 * cloud on loopback that verifies the Ed25519 signature for real. One test runs the real entry point as a process.
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function stateDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'meta-lister-inventory-agent-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

async function cloudFor(): Promise<FakeCloud> {
  const cloud = await startFakeCloud();
  cleanups.push(() => cloud.close());
  return cloud;
}

async function until(what: string, condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function logLines(): { lines: Record<string, unknown>[]; logger: ReturnType<typeof createLogger> } {
  const lines: Record<string, unknown>[] = [];
  return { lines, logger: createLogger({ svc: 'inventory-agent' }, (line) => void lines.push(JSON.parse(line) as Record<string, unknown>)) };
}

/** A fetcher stand-in: answers every request with a fixed response and counts. */
function fakeFetcher(answer: (request: FetchRequest) => FetchResultBody = () => ({ ok: true, status: 200, final_url: 'https://www.dealer.example/', headers: {}, body_base64: 'aGk=', elapsed_ms: 5 })): AgentFetcher & { served: FetchRequest[] } {
  const served: FetchRequest[] = [];
  return {
    served,
    fetch: async (request) => {
      served.push(request);
      return answer(request);
    },
    get browserOpen() {
      return served.length > 0;
    },
    get fetchesDone() {
      return served.length;
    },
    lastError: undefined,
  };
}

let seq = 0;
const fetchRequest = (over: Partial<FetchRequest> = {}): FetchRequest => ({
  id: `req-${++seq}-0123456789`,
  url: 'https://www.dealer.example/new-inventory/index.htm',
  kind: 'document',
  allowed_hosts: ['www.dealer.example'],
  timeout_ms: 20_000,
  max_bytes: 1024 * 1024,
  ...over,
});

describe('inventory agent: settings', () => {
  const base = { META_LISTER_INVENTORY_CLOUD_URL: 'https://cloud.example:8443', META_LISTER_INVENTORY_DEVICE_ID: 'dev_1' };

  it('reads the environment with the documented defaults', () => {
    const config = loadConfig(base);
    expect(config).toEqual({ cloudUrl: 'https://cloud.example:8443', deviceId: 'dev_1', stateDir: path.resolve('/var/lib/meta-lister-inventory'), minAvailableMib: 1500, headlessForTests: false });
    const full = loadConfig({
      ...base,
      META_LISTER_INVENTORY_CA_FILE: '/etc/meta-lister/pilot-ca.crt',
      META_LISTER_INVENTORY_STATE_DIR: '/srv/inv',
      META_LISTER_INVENTORY_MIN_AVAILABLE_MIB: '800',
      META_LISTER_INVENTORY_DISPLAY: ':99',
      META_LISTER_INVENTORY_HEADLESS_FOR_TESTS: '1',
    });
    expect(full).toMatchObject({ caFile: '/etc/meta-lister/pilot-ca.crt', stateDir: path.resolve('/srv/inv'), minAvailableMib: 800, display: ':99', headlessForTests: true });
    // Only the exact value 1 turns the test mode on.
    expect(loadConfig({ ...base, META_LISTER_INVENTORY_HEADLESS_FOR_TESTS: 'true' }).headlessForTests).toBe(false);
  });

  it('names the setting that is missing or wrong', () => {
    expect(() => loadConfig({})).toThrow(new ConfigError('META_LISTER_INVENTORY_CLOUD_URL is not set'));
    expect(() => loadConfig({ META_LISTER_INVENTORY_CLOUD_URL: base.META_LISTER_INVENTORY_CLOUD_URL })).toThrow('META_LISTER_INVENTORY_DEVICE_ID is not set');
    expect(() => loadConfig({ ...base, META_LISTER_INVENTORY_CLOUD_URL: 'cloud.example' })).toThrow('is not a URL');
    expect(() => loadConfig({ ...base, META_LISTER_INVENTORY_CLOUD_URL: 'ftp://cloud.example' })).toThrow('https:// or http://');
    expect(() => loadConfig({ ...base, META_LISTER_INVENTORY_CLOUD_URL: 'https://user:pw@cloud.example' })).toThrow('user name or password');
    expect(() => loadConfig({ ...base, META_LISTER_INVENTORY_MIN_AVAILABLE_MIB: 'lots' })).toThrow('META_LISTER_INVENTORY_MIN_AVAILABLE_MIB');
    expect(() => loadConfig({ ...base, META_LISTER_INVENTORY_DISPLAY: 'localhost:0; rm -rf /' })).toThrow('META_LISTER_INVENTORY_DISPLAY');
  });

  it('reads MemAvailable and the release version', () => {
    expect(parseMemAvailableMib('MemTotal:       16303428 kB\nMemFree:          812340 kB\nMemAvailable:    3145728 kB\nBuffers:  1 kB\n')).toBe(3072);
    expect(parseMemAvailableMib('MemTotal: 1 kB\n')).toBeNull();
    expect(readTreeResidentMib()).toBeGreaterThan(10);
    const dir = stateDir();
    expect(readReleaseVersion(dir)).toBe('unknown');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '0.1.0' }));
    expect(readReleaseVersion(dir)).toBe('0.1.0');
    writeFileSync(path.join(dir, 'RELEASE.json'), JSON.stringify({ name: 'x', version: '2026.12.01-1' }));
    expect(readReleaseVersion(dir)).toBe('2026.12.01-1');
  });
});

describe('inventory agent: key', () => {
  it('creates an Ed25519 key pair once, private to the agent, public for the worker to read', () => {
    const dir = path.join(stateDir(), 'state');
    const first = loadOrCreateAgentKey(dir);
    expect(first.created).toBe(true);
    const publicPem = readFileSync(path.join(dir, PUBLIC_KEY_FILE), 'utf8');
    expect(publicPem).toBe(first.publicKeyPem);
    expect(publicPem).toContain('-----BEGIN PUBLIC KEY-----');
    expect(isEd25519PublicKeyPem(publicPem)).toBe(true);
    // What the worker sends to the cloud's agent-key route fits the contract.
    expect(AgentKeyRequestSchema.safeParse({ public_key_pem: publicPem }).success).toBe(true);
    expect(readFileSync(path.join(dir, PRIVATE_KEY_FILE), 'utf8')).toContain('-----BEGIN PRIVATE KEY-----');
    if (process.platform !== 'win32') {
      expect(statSync(path.join(dir, PRIVATE_KEY_FILE)).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(dir, PUBLIC_KEY_FILE)).mode & 0o777).toBe(0o644);
    }
    const signature = first.sign(agentChallengeText('dev_1', 'nonce-nonce-nonce-1'));
    expect(verifyB64(publicPem, 'inventory-agent:dev_1:nonce-nonce-nonce-1', signature)).toBe(true);

    // A second start keeps the key; a lost public file is written again from the private key.
    rmSync(path.join(dir, PUBLIC_KEY_FILE));
    const second = loadOrCreateAgentKey(dir);
    expect(second.created).toBe(false);
    expect(second.publicKeyPem).toBe(publicPem);
    expect(readFileSync(path.join(dir, PUBLIC_KEY_FILE), 'utf8')).toBe(publicPem);
    // The object handed around holds no private key text.
    expect(JSON.stringify(second)).not.toContain('PRIVATE');
  });

  it('refuses a private key file that is not an Ed25519 key, without printing it', () => {
    const dir = stateDir();
    writeFileSync(path.join(dir, PRIVATE_KEY_FILE), 'not a key: s3cret-material');
    expect(() => loadOrCreateAgentKey(dir)).toThrow(/does not hold an Ed25519 private key/);
    try {
      loadOrCreateAgentKey(dir);
    } catch (err) {
      expect(String(err)).not.toContain('s3cret-material');
    }
  });
});

describe('inventory agent: cloud client', () => {
  it('signs the challenge, polls with its token, and signs in again after a 401 and before expiry', async () => {
    const cloud = await cloudFor();
    const key = loadOrCreateAgentKey(stateDir());
    cloud.registerKey(key.publicKeyPem);
    const client = new AgentCloudClient({ cloudUrl: cloud.url, deviceId: cloud.deviceId, sign: key.sign });
    const body = { instance_id: 'instance-1', version: '0.1.0', capabilities: [INVENTORY_AGENT_CAPABILITY] };

    expect(await client.poll(body)).toBeNull();
    expect(await client.poll(body)).toBeNull();
    expect(cloud.counts).toMatchObject({ challenges: 1, tokens: 1, unauthorized: 0 });

    const wanted = fetchRequest();
    cloud.enqueue(wanted);
    expect(await client.poll(body)).toEqual(wanted);
    expect(await client.postResult(wanted.id, { ok: false, code: 'TIMEOUT', detail: 'slow' })).toBe('accepted');
    expect(cloud.results.get(wanted.id)).toEqual({ ok: false, code: 'TIMEOUT', detail: 'slow' });
    cloud.forget.add('gone-request-1');
    expect(await client.postResult('gone-request-1', { ok: false, code: 'TIMEOUT', detail: 'slow' })).toBe('dropped');

    // The cloud forgets the token (a restart, a new key registration): one 401, one new sign-in, the call succeeds.
    cloud.revokeTokens();
    expect(await client.poll(body)).toBeNull();
    expect(cloud.counts).toMatchObject({ challenges: 2, tokens: 2, unauthorized: 1 });

    // A token with less than a minute left is replaced before it is used.
    cloud.revokeTokens();
    cloud.tokenLifetimeMs = 30_000;
    expect(await client.poll(body)).toBeNull();
    expect(await client.poll(body)).toBeNull();
    expect(cloud.counts).toMatchObject({ challenges: 4, tokens: 4, unauthorized: 2 });
    expect(cloud.violations).toEqual([]);
  });

  it('reports a refused sign-in as such while the key is not registered or is the wrong one', async () => {
    const cloud = await cloudFor();
    const key = loadOrCreateAgentKey(stateDir());
    const client = new AgentCloudClient({ cloudUrl: cloud.url, deviceId: cloud.deviceId, sign: key.sign });
    const body = { instance_id: 'instance-1', version: '0.1.0', capabilities: [INVENTORY_AGENT_CAPABILITY] };
    await expect(client.poll(body)).rejects.toMatchObject({ status: 403, code: 'AGENT_KEY_NOT_REGISTERED' });
    await expect(client.poll(body)).rejects.toBeInstanceOf(AuthRefused);

    // Another agent's key is registered: the signature does not verify.
    cloud.registerKey(loadOrCreateAgentKey(stateDir()).publicKeyPem);
    await expect(client.poll(body)).rejects.toMatchObject({ status: 401, code: 'BAD_SIGNATURE' });
    expect(cloud.counts.tokensRefused).toBe(1);
    cloud.registerKey(key.publicKeyPem);
    expect(await client.poll(body)).toBeNull();
  });
});

describe('inventory agent: poll loop', () => {
  it('waits quietly until its key is registered, then serves requests one at a time', async () => {
    const cloud = await cloudFor();
    const key = loadOrCreateAgentKey(stateDir());
    const { lines, logger } = logLines();
    const fetcher = fakeFetcher();
    const agent = new InventoryAgent({
      cloud: new AgentCloudClient({ cloudUrl: cloud.url, deviceId: cloud.deviceId, sign: key.sign }),
      fetcher,
      version: '2026.12.01-1',
      logger,
      readMemoryMib: () => 321,
      readMachineAvailableMib: () => 2048,
      backoffMinMs: 20,
      backoffMaxMs: 80,
    });
    cleanups.push(() => agent.stop());
    agent.start();

    // Not registered yet: several refused tries, one log line.
    await until('refused sign-ins', () => cloud.counts.challengesRefused >= 4);
    expect(agent.state).toBe('waiting-for-key-registration');
    expect(lines.filter((l) => l['msg'] === 'inventory agent: waiting-for-key-registration')).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(cloud.polls).toHaveLength(0);

    // The worker registers the key: the agent connects by itself.
    cloud.registerKey(key.publicKeyPem);
    await until('the connection', () => agent.state === 'connected' && cloud.polls.length >= 2);
    expect(lines.map((l) => l['msg'])).toEqual(['inventory agent: waiting-for-key-registration', 'inventory agent: connected']);
    const poll = cloud.polls[0]!;
    expect(poll.instance_id).toBe(agent.instanceId);
    expect(poll.instance_id.length).toBeGreaterThanOrEqual(8);
    expect(poll.version).toBe('2026.12.01-1');
    expect(poll.capabilities).toEqual(['inventory_fetch_v1']);
    expect(poll.stats).toMatchObject({ memory_mib: 321, machine_available_mib: 2048, browser_open: false, fetches_done: 0 });

    const one = fetchRequest();
    const two = fetchRequest();
    cloud.enqueue(one);
    cloud.enqueue(two);
    expect(await cloud.waitForResult(one.id)).toMatchObject({ ok: true, status: 200 });
    expect(await cloud.waitForResult(two.id)).toMatchObject({ ok: true, status: 200 });
    expect(fetcher.served.map((r) => r.id)).toEqual([one.id, two.id]);
    await until('a poll after the work', () => cloud.polls.at(-1)?.stats?.['fetches_done'] === 2);
    expect(cloud.polls.at(-1)!.stats).toMatchObject({ browser_open: true, fetches_done: 2 });

    // A result the cloud no longer waits for is dropped, and the loop goes on.
    const gone = fetchRequest();
    cloud.forget.add(gone.id);
    cloud.enqueue(gone);
    const next = fetchRequest();
    cloud.enqueue(next);
    await cloud.waitForResult(next.id);
    expect(cloud.results.has(gone.id)).toBe(false);
    expect(lines.some((l) => l['msg'] === 'inventory result dropped: the cloud no longer waits for it' && l['request_id'] === gone.id)).toBe(true);
    expect(cloud.violations).toEqual([]);
    // No key or token text in any log line.
    expect(JSON.stringify(lines)).not.toMatch(/PRIVATE KEY|Bearer /);
  });

  it('waits out a cloud that cannot be reached and comes back, with one line per change', async () => {
    const cloud = await cloudFor();
    const key = loadOrCreateAgentKey(stateDir());
    cloud.registerKey(key.publicKeyPem);
    const { lines, logger } = logLines();
    let down = true;
    const real = new AgentCloudClient({ cloudUrl: cloud.url, deviceId: cloud.deviceId, sign: key.sign });
    const pauses: number[] = [];
    let tries = 0;
    const agent = new InventoryAgent({
      cloud: {
        poll: async (body, signal) => {
          if (down) {
            tries += 1;
            pauses.push(Date.now());
            throw new Error('connect ECONNREFUSED 203.0.113.9:8443');
          }
          return real.poll(body, signal);
        },
        postResult: (id, result, signal) => real.postResult(id, result, signal),
      },
      fetcher: fakeFetcher(),
      version: '0.1.0',
      logger,
      backoffMinMs: 20,
      backoffMaxMs: 80,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until('failed tries', () => tries >= 6);
    expect(agent.state).toBe('cloud-unreachable');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'inventory agent: cloud-unreachable' });
    // The pause grows (20, 40, 80, 80 ...) and never passes the cap.
    const gaps = pauses.slice(1).map((t, i) => t - pauses[i]!);
    expect(gaps[0]!).toBeLessThan(gaps[2]! + 30);
    expect(Math.max(...gaps)).toBeLessThan(1000);

    down = false;
    await until('the connection', () => agent.state === 'connected');
    expect(cloud.polls.at(-1)!.stats?.['last_error']).toContain('cloud unreachable');
    expect(lines.map((l) => l['msg'])).toEqual(['inventory agent: cloud-unreachable', 'inventory agent: connected']);
  });

  it('fetches a real page through the real fetcher and hands the raw body to the cloud', async () => {
    const cloud = await cloudFor();
    const site = await startFixtureSite();
    cleanups.push(() => site.close());
    const key = loadOrCreateAgentKey(stateDir());
    cloud.registerKey(key.publicKeyPem);
    const fetcher = new PageFetcher({ headless: true, allowLoopbackForTests: AGENT_TEST_LOOPBACK });
    cleanups.push(() => fetcher.close());
    const agent = new InventoryAgent({
      cloud: new AgentCloudClient({ cloudUrl: cloud.url, deviceId: cloud.deviceId, sign: key.sign }),
      fetcher,
      version: '0.1.0',
      backoffMinMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();

    const page = fetchRequest({ url: `${site.origin}/page`, allowed_hosts: ['127.0.0.1'] });
    const denied = fetchRequest({ url: `${site.origin}/denied`, allowed_hosts: ['127.0.0.1'] });
    const outside = fetchRequest({ url: `${site.origin}/redirect-out`, allowed_hosts: ['127.0.0.1'] });
    cloud.enqueue(page);
    cloud.enqueue(denied);
    cloud.enqueue(outside);
    const result = await cloud.waitForResult(page.id);
    if (!result.ok) throw new Error(`expected a response, got ${result.code}`);
    expect(Buffer.from(result.body_base64, 'base64').equals(PAGE_BODY)).toBe(true);
    expect(await cloud.waitForResult(denied.id)).toMatchObject({ ok: true, status: 403 });
    expect(await cloud.waitForResult(outside.id)).toMatchObject({ ok: false, code: 'HOST_NOT_ALLOWED' });
    expect(site.seen).toEqual(['GET /page', 'GET /denied', 'GET /redirect-out']);
    await until('the health report', () => cloud.polls.at(-1)?.stats?.['fetches_done'] === 3);
    expect(cloud.polls.at(-1)!.stats).toMatchObject({ browser_open: true, fetches_done: 3 });
    expect(String(cloud.polls.at(-1)!.stats?.['last_error'])).toMatch(/^HOST_NOT_ALLOWED/);
    expect(cloud.violations).toEqual([]);
  });
});

describe('inventory agent: the process', () => {
  const NODE = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.join(root, 'src', 'inventory-agent', 'main.ts')];

  function run(env: Record<string, string>) {
    // Nothing of the developer's own META_LISTER_* settings reaches the child.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('META_LISTER_')));
    const child = spawn(process.execPath, NODE, { cwd: root, env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let out = '';
    let err = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (err += d.toString()));
    const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    cleanups.push(() => void (child.exitCode === null && child.kill()));
    return { child, exit, out: () => out, err: () => err };
  }

  it('refuses to start with exit code 2 and a plain message when a required setting is missing', async () => {
    const missing = run({ META_LISTER_INVENTORY_DEVICE_ID: 'dev_1' });
    expect(await missing.exit).toBe(2);
    expect(missing.err()).toContain('Refusing to start: META_LISTER_INVENTORY_CLOUD_URL is not set');

    const noCa = run({ META_LISTER_INVENTORY_CLOUD_URL: 'https://cloud.example', META_LISTER_INVENTORY_DEVICE_ID: 'dev_1', META_LISTER_INVENTORY_STATE_DIR: stateDir(), META_LISTER_INVENTORY_CA_FILE: path.join(stateDir(), 'missing-ca.crt') });
    expect(await noCa.exit).toBe(2);
    expect(noCa.err()).toContain('META_LISTER_INVENTORY_CA_FILE cannot be read');
  }, 120_000);

  it('creates its key, connects once the key is registered, never allows loopback, and stops with exit code 0', async () => {
    const cloud = await cloudFor();
    const site = await startFixtureSite();
    cleanups.push(() => site.close());
    const dir = stateDir();
    const agent = run({
      META_LISTER_INVENTORY_CLOUD_URL: cloud.url,
      META_LISTER_INVENTORY_DEVICE_ID: cloud.deviceId,
      META_LISTER_INVENTORY_STATE_DIR: dir,
      META_LISTER_INVENTORY_HEADLESS_FOR_TESTS: '1',
    });
    // What the worker does: read the world-readable public key and register it.
    await until('the public key file', () => existsSync(path.join(dir, PUBLIC_KEY_FILE)), 60_000);
    await until('a refused sign-in', () => cloud.counts.challengesRefused >= 1, 60_000);
    cloud.registerKey(readFileSync(path.join(dir, PUBLIC_KEY_FILE), 'utf8'));
    await until('the first poll', () => cloud.polls.length >= 1, 60_000);
    expect(cloud.polls[0]!.capabilities).toEqual(['inventory_fetch_v1']);
    expect(cloud.polls[0]!.version).toBe((JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version);

    // The production entry point has no loopback allowance: the request is refused before any browser starts.
    const local = fetchRequest({ url: `${site.origin}/page`, allowed_hosts: ['127.0.0.1'] });
    cloud.enqueue(local);
    expect(await cloud.waitForResult(local.id)).toMatchObject({ ok: false, code: 'ADDRESS_NOT_ALLOWED' });
    expect(site.seen).toEqual([]);

    agent.child.send({ cmd: 'stop' });
    expect(await agent.exit).toBe(0);
    const lines = agent
      .out()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.every((l) => l['svc'] === 'inventory-agent')).toBe(true);
    expect(lines.map((l) => l['msg'])).toEqual(expect.arrayContaining(['inventory agent key created', 'inventory agent running', 'inventory agent: waiting-for-key-registration', 'inventory agent: connected']));
    expect(lines.filter((l) => l['msg'] === 'inventory agent: waiting-for-key-registration')).toHaveLength(1);
    expect(agent.out() + agent.err()).not.toMatch(/PRIVATE KEY|BEGIN PUBLIC KEY/);
    expect(cloud.violations).toEqual([]);
  }, 180_000);
});
