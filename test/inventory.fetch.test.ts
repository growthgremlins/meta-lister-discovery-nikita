import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSafeFetcher,
  FetchError,
  ipAddressProblem,
  parseFetchSource,
  parseRobots,
  robotsAllows,
  type FetchSource,
  type SafeFetcherOptions,
} from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { dnsStub, type StubAnswer } from './helpers/dns-stub.js';

/*
 * Every server here listens on 127.0.0.1, port 0. Names such as dealer.test reach it only through the stub resolver,
 * and only with the test-only loopback token. Tests that refuse an address never get as far as connecting to it.
 */

const MiB = 1024 * 1024;
const CONTACT = 'https://dreidas.example/inventory-bot';
const UA = 'MetaListerInventoryBot/0.1 (+https://dreidas.example/inventory-bot)';
const START = Date.parse('2026-11-11T09:00:00.000Z');

class FakeClock {
  t = START;
  readonly sleeps: number[] = [];
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.sleeps.push(ms);
    this.t += ms;
  };
  advance(ms: number): void {
    this.t += ms;
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

interface Seen {
  path: string;
  host: string;
  headers: IncomingMessage['headers'];
  at: number;
}

interface Site {
  port: number;
  seen: Seen[];
  /** Paths requested, robots.txt left out. */
  pages: () => string[];
  robotsHits: () => number;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function listen(server: Server | NetServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

async function site(routes: Record<string, Handler>, clock?: FakeClock): Promise<Site> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: url.pathname + url.search, host: req.headers.host ?? '', headers: req.headers, at: clock ? clock.now() : Date.now() });
    const handler = routes[url.pathname + url.search] ?? routes[url.pathname];
    if (handler) return handler(req, res);
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  const port = await listen(server);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    port,
    seen,
    pages: () => seen.filter((s) => !s.path.startsWith('/robots.txt')).map((s) => s.path),
    robotsHits: () => seen.filter((s) => s.path === '/robots.txt').length,
  };
}

const reply =
  (status: number, headers: Record<string, string>, body: string | Buffer = ''): Handler =>
  (_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
const html = (body: string | Buffer, status = 200, headers: Record<string, string> = {}): Handler =>
  reply(status, { 'content-type': 'text/html; charset=utf-8', ...headers }, body);
const redirect = (location: string, status = 302): Handler => reply(status, { location });
const robots = (text: string): Handler => reply(200, { 'content-type': 'text/plain' }, text);
const drop: Handler = (req) => req.socket.destroy();
function sequence(...handlers: Handler[]): Handler {
  let i = 0;
  return (req, res) => handlers[Math.min(i++, handlers.length - 1)]!(req, res);
}

interface SetupOptions {
  routes?: Record<string, Handler>;
  hosts?: Record<string, StubAnswer | { sequence: readonly StubAnswer[] }>;
  options?: Partial<SafeFetcherOptions>;
  source?: Partial<FetchSource>;
}

async function setup(o: SetupOptions = {}) {
  const clock = new FakeClock();
  const s = await site(o.routes ?? {}, clock);
  const dns = dnsStub({ 'dealer.test': ['127.0.0.1'], 'cdn.test': ['127.0.0.1'], ...o.hosts });
  const fetcher = createSafeFetcher({
    contactUrl: CONTACT,
    resolver: dns.resolve,
    clock,
    allowLoopbackForTests: LOOPBACK_FOR_TESTS,
    ...o.options,
  });
  const run = fetcher.startRun({ siteHost: 'dealer.test', extraHosts: ['cdn.test'], ...o.source });
  const url = (p: string, host = 'dealer.test') => `http://${host}:${s.port}${p}`;
  return { clock, s, dns, fetcher, run, url };
}

async function failure(p: Promise<unknown>): Promise<FetchError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof FetchError) return error;
    throw error;
  }
  throw new Error('expected the fetch to fail');
}

type HandleConnect = (this: unknown, req: unknown, address: string, port: number, ...rest: unknown[]) => number;

/*
 * Makes every connect to one port fail synchronously with a libuv error, the way Windows answers ENOBUFS when it has
 * briefly run out of socket buffers. The stub sits on the socket handle (Node's internal TCP class, reached through a
 * real socket's handle), so the failure happens inside Node's own internalConnect, exactly where it did in the
 * integration runs. Nothing in the fetcher changes for the test.
 */
function failConnectsTo(port: number, errname = 'ENOBUFS'): { attempts: () => number } {
  const errno = [...getSystemErrorMap()].find(([, [name]]) => name === errname)?.[0];
  if (errno === undefined) throw new Error(`no libuv error code for ${errname}`);
  const probe = netConnect(port, '127.0.0.1');
  const proto = Object.getPrototypeOf((probe as unknown as { _handle: object })._handle) as { connect: HandleConnect; connect6: HandleConnect };
  probe.on('error', () => {});
  probe.destroy();
  const originals = { connect: proto.connect, connect6: proto.connect6 };
  let attempts = 0;
  const stub = (original: HandleConnect): HandleConnect =>
    function (this: unknown, req, address, p, ...rest) {
      if (p !== port) return original.call(this, req, address, p, ...rest);
      attempts++;
      return errno;
    };
  proto.connect = stub(originals.connect);
  proto.connect6 = stub(originals.connect6);
  cleanups.push(() => {
    proto.connect = originals.connect;
    proto.connect6 = originals.connect6;
  });
  return { attempts: () => attempts };
}

/**
 * Runs `run` and collects the uncaught exceptions meanwhile (Vitest reports them as well; this makes the test itself
 * fail). Fails if `run` does not settle within `settleMs`: a socket that failed before anyone listened never emits
 * 'close', so the request hangs, and not even the total timeout can end it.
 */
async function uncaughtDuring<T>(run: () => Promise<T>, settleMs = 5000): Promise<{ result: T; uncaught: unknown[] }> {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => uncaught.push(error);
  process.on('uncaughtException', record);
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      run(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the fetch did not settle within ${settleMs} ms; uncaught meanwhile: ${uncaught.join('; ')}`)), settleMs);
      }),
    ]);
    // Let anything queued by the failed sockets run before looking.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { result, uncaught };
  } finally {
    clearTimeout(timer);
    process.off('uncaughtException', record);
  }
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

describe('address rules', () => {
  it('refuses every non-public IPv4 range, cloud metadata included', () => {
    for (const ip of [
      '127.0.0.1', '127.255.255.254', // loopback
      '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1', '192.168.255.255', // RFC 1918
      '169.254.0.1', '169.254.169.254', '169.254.170.2', // link-local and the metadata services on it
      '100.64.0.1', '100.127.255.255', '100.100.100.200', // CGNAT, Alibaba metadata
      '0.0.0.0', '0.1.2.3', // unspecified, "this network"
      '224.0.0.1', '239.255.255.250', // multicast
      '240.0.0.1', '255.255.255.255', // reserved, broadcast
      '192.0.0.8', '192.0.2.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '192.88.99.1', // special use
      '168.63.129.16', // Azure host services
    ]) {
      expect(ipAddressProblem(ip), ip).not.toBeNull();
    }
  });

  it('refuses IPv6 loopback, unspecified, link-local, ULA, multicast, documentation and every IPv4-embedding form', () => {
    for (const ip of [
      '::1', '0:0:0:0:0:0:0:1', '::',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:8.8.8.8', '0:0:0:0:0:ffff:a00:1', // IPv4-mapped
      '::127.0.0.1', '::8.8.8.8', // IPv4-compatible
      '64:ff9b::a00:1', '64:ff9b::808:808', '64:ff9b:1::1', // NAT64
      '2002:a00:1::1', '2002:808:808::1', // 6to4
      '2001::1', '2001:0:4136:e378::1', // Teredo
      'fe80::1', 'fe80::1%eth0', 'febf::1', 'fec0::1', // link-local, site-local
      'fc00::1', 'fd00:ec2::254', 'fdff:ffff::1', // ULA, AWS metadata
      'ff02::1', 'ff0e::1', // multicast
      '2001:db8::1', '3fff::1', '100::1', // documentation, discard
    ]) {
      expect(ipAddressProblem(ip), ip).not.toBeNull();
    }
  });

  it('accepts ordinary public addresses, including the ones right next to a refused range', () => {
    for (const ip of [
      '8.8.8.8', '1.1.1.1', '11.0.0.1', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1',
      '169.253.255.255', '169.255.0.1', '192.167.255.255', '192.169.0.1', '198.17.255.255', '198.20.0.1',
      '223.255.255.254', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '2001:4860:4860::8888',
    ]) {
      expect(ipAddressProblem(ip), ip).toBeNull();
    }
  });

  it('refuses anything that is not an IP address', () => {
    for (const ip of ['', 'dealer.test', '1.2.3', '1.2.3.256', '01.2.3.4', '::g', '1:2:3:4:5:6:7:8:9', '1::2::3']) {
      expect(ipAddressProblem(ip), ip).not.toBeNull();
    }
  });

  it('lets the loopback switch open loopback and nothing else', () => {
    expect(ipAddressProblem('127.0.0.1', { allowLoopback: true })).toBeNull();
    expect(ipAddressProblem('::1', { allowLoopback: true })).toBeNull();
    for (const ip of ['10.0.0.1', '169.254.169.254', '::ffff:127.0.0.1', '192.168.1.1', 'fc00::1', '0.0.0.0']) {
      expect(ipAddressProblem(ip, { allowLoopback: true }), ip).not.toBeNull();
    }
  });
});

describe('robots.txt rules (RFC 9309)', () => {
  const allows = (text: string, p: string) => robotsAllows(parseRobots(text, 'MetaListerInventoryBot'), p);

  it('uses our own group, matched without regard to case, and ignores groups for other crawlers', () => {
    const text = 'User-agent: OtherBot\nDisallow: /\n\nUser-agent: metalisterinventorybot\nDisallow: /private\n';
    expect(allows(text, '/inventory')).toBe(true);
    expect(allows(text, '/private/1')).toBe(false);
  });

  it('falls back to the * group only when no group names us', () => {
    expect(allows('User-agent: *\nDisallow: /used\n', '/used/1')).toBe(false);
    expect(allows('User-agent: *\nDisallow: /used\n', '/new')).toBe(true);
    const both = 'User-agent: *\nDisallow: /\n\nUser-agent: MetaListerInventoryBot/0.1\nAllow: /\n';
    expect(allows(both, '/inventory')).toBe(true);
  });

  it('merges every group that names us, and lets one group name several crawlers', () => {
    const merged = 'User-agent: MetaListerInventoryBot\nDisallow: /a\n\nUser-agent: MetaListerInventoryBot\nDisallow: /b\n';
    expect(allows(merged, '/a')).toBe(false);
    expect(allows(merged, '/b')).toBe(false);
    expect(allows(merged, '/c')).toBe(true);
    expect(allows('User-agent: OtherBot\nUser-agent: MetaListerInventoryBot\nDisallow: /x\n', '/x')).toBe(false);
  });

  it('uses the longest matching rule, and Allow when an Allow and a Disallow are equally long', () => {
    const text = 'User-agent: *\nDisallow: /inventory\nAllow: /inventory/used\n';
    expect(allows(text, '/inventory/new')).toBe(false);
    expect(allows(text, '/inventory/used/1')).toBe(true);
    expect(allows('User-agent: *\nDisallow: /inventory/used\nAllow: /inventory\n', '/inventory/used/1')).toBe(false);
    expect(allows('User-agent: *\nAllow: /page\nDisallow: /page\n', '/page')).toBe(true);
  });

  it('supports * and $ and matches against the path with its query', () => {
    const text = 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /search*sort=\nDisallow: /*?print=1\n';
    expect(allows(text, '/brochure.pdf')).toBe(false);
    expect(allows(text, '/brochure.pdf?page=2')).toBe(true);
    expect(allows(text, '/search?q=suv&sort=price')).toBe(false);
    expect(allows(text, '/search?q=suv')).toBe(true);
    expect(allows(text, '/vehicle/5?print=1')).toBe(false);
  });

  it('compares percent-encoded and plain characters as equal', () => {
    expect(allows('User-agent: *\nDisallow: /%7Eadmin\n', '/~admin/x')).toBe(false);
    expect(allows('User-agent: *\nDisallow: /~staff\n', '/%7estaff')).toBe(false);
    expect(allows('User-agent: *\nDisallow: /fahrzeug/größe\n', '/fahrzeug/gr%C3%B6%C3%9Fe')).toBe(false);
  });

  it('treats an empty Disallow as no rule and ignores rules before any user-agent, comments, a BOM and CRLF', () => {
    const text = '﻿Disallow: /early\r\nUser-agent: * # everyone\r\nDisallow: # nothing\r\nDisallow: /late # why\r\n';
    expect(allows(text, '/early')).toBe(true);
    expect(allows(text, '/late/1')).toBe(false);
    expect(allows(text, '/')).toBe(true);
  });

  it('always allows /robots.txt itself', () => {
    expect(allows('User-agent: *\nDisallow: /\n', '/robots.txt')).toBe(true);
    expect(allows('User-agent: *\nDisallow: /\n', '/')).toBe(false);
  });

  it('reads Crawl-delay from the group that applies', () => {
    const ours = 'User-agent: *\nCrawl-delay: 9\n\nUser-agent: MetaListerInventoryBot\nCrawl-delay: 3.5\nDisallow:\n';
    expect(parseRobots(ours, 'MetaListerInventoryBot').crawlDelayMs).toBe(3500);
    expect(parseRobots('User-agent: *\nCrawl-delay: 9\n', 'MetaListerInventoryBot').crawlDelayMs).toBe(9000);
    expect(parseRobots('User-agent: *\nCrawl-delay: soon\n', 'MetaListerInventoryBot').crawlDelayMs).toBeNull();
  });

  it('stays fast on a pattern built to make a backtracking matcher hang', () => {
    const text = `User-agent: *\nDisallow: /${'*a'.repeat(40)}b\n`;
    const started = performance.now();
    expect(allows(text, `/${'a'.repeat(5000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('SSRF protection', () => {
  function bare(answer: StubAnswer) {
    const dns = dnsStub({ 'dealer.test': answer });
    // No loopback token: this is exactly how production builds the fetcher.
    const fetcher = createSafeFetcher({ contactUrl: CONTACT, resolver: dns.resolve, clock: new FakeClock(), connectTimeoutMs: 200 });
    return { dns, run: fetcher.startRun({ siteHost: 'dealer.test' }) };
  }

  it('refuses a host whose DNS answer is loopback, private, link-local, CGNAT, multicast, reserved or metadata', async () => {
    for (const answer of [
      ['127.0.0.1'], ['10.1.2.3'], ['172.16.5.4'], ['192.168.1.10'], ['169.254.169.254'], ['100.64.0.1'], ['100.100.100.200'],
      ['0.0.0.0'], ['224.0.0.251'], ['240.0.0.1'], ['255.255.255.255'], ['::1'], ['::'], ['::ffff:10.0.0.1'],
      ['::ffff:169.254.169.254'], ['64:ff9b::a9fe:a9fe'], ['2002:a9fe:a9fe::1'], ['fe80::1'], ['fc00::1'], ['fd00:ec2::254'],
      ['ff02::1'],
      ['8.8.8.8', '10.0.0.1'], // one bad answer spoils the host
      ['2606:4700:4700::1111', 'fd12::1'],
    ]) {
      const { dns, run } = bare(answer);
      const err = await failure(run.fetch('http://dealer.test/', 'html'));
      expect(err.code, answer.join(',')).toBe('SSRF_BLOCKED');
      expect(dns.count('dealer.test')).toBeGreaterThan(0);
    }
  });

  it('refuses IP literals and local names in the URL itself, before any DNS lookup', async () => {
    for (const url of [
      'http://127.0.0.1/', 'http://[::1]/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://017700000001/',
      'http://[::ffff:169.254.169.254]/', 'http://169.254.169.254/latest/meta-data/', 'http://[fd00:ec2::254]/',
      'http://10.0.0.1:8080/', 'http://localhost/', 'http://shop.localhost/', 'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      const { dns, run } = bare(['8.8.8.8']);
      const err = await failure(run.fetch(url, 'html'));
      expect(err.code, url).toBe('SSRF_BLOCKED');
      expect(dns.calls, url).toEqual([]);
    }
  });

  it('accepts only http and https, without user names or passwords', async () => {
    for (const url of [
      'ftp://dealer.test/', 'file:///etc/passwd', 'gopher://dealer.test/', 'data:text/html,hi', 'javascript:alert(1)',
      'http://user:secret@dealer.test/', 'http://user@dealer.test/', 'not a url',
    ]) {
      const { dns, run } = bare(['8.8.8.8']);
      const err = await failure(run.fetch(url, 'html'));
      expect(err.code, url).toBe('SSRF_BLOCKED');
      expect(dns.calls, url).toEqual([]);
    }
  });

  it('connects to the address it checked, so a DNS answer that changes later is never used', async () => {
    const { run, url, dns } = await setup({
      routes: { '/': html('<p>stock</p>') },
      hosts: { 'dealer.test': { sequence: [['127.0.0.1'], ['127.0.0.1'], ['10.0.0.1']] } },
    });
    const res = await run.fetch(url('/'), 'html');
    expect(res.body.toString()).toBe('<p>stock</p>');
    expect(res.evidence.remoteAddress).toBe('127.0.0.1');
    expect(dns.count('dealer.test')).toBe(2); // robots.txt, then the page: one lookup each, none at connect time
  });

  it('checks DNS again on every redirect hop (public answer first, private next)', async () => {
    const { run, url, s } = await setup({
      routes: { '/old': redirect('/new'), '/new': html('moved') },
      hosts: { 'dealer.test': { sequence: [['127.0.0.1'], ['127.0.0.1'], ['10.0.0.1']] } },
    });
    const err = await failure(run.fetch(url('/old'), 'html'));
    expect(err.code).toBe('SSRF_BLOCKED');
    expect(s.pages()).toEqual(['/old']);
  });

  it('refuses a redirect to an IP literal, an IPv4-mapped address or an allowed host that resolves privately', async () => {
    const { run, url, s } = await setup({
      routes: {
        '/to-metadata': redirect('http://169.254.169.254/latest/meta-data/'),
        '/to-mapped': (_req, res) => redirect(`http://[::ffff:127.0.0.1]:${s.port}/`)(_req, res),
        '/to-cdn': (_req, res) => redirect(`http://cdn.test:${s.port}/img.jpg`)(_req, res),
      },
      hosts: { 'cdn.test': ['192.168.0.5'] },
    });
    for (const p of ['/to-metadata', '/to-mapped', '/to-cdn']) {
      expect((await failure(run.fetch(url(p), 'html'))).code, p).toBe('SSRF_BLOCKED');
    }
    expect(s.pages()).toEqual(['/to-metadata', '/to-mapped', '/to-cdn']);
  });

  it('normalises international host names to punycode before checking and connecting', async () => {
    const { run, s, dns } = await setup({
      routes: { '/': html('ok') },
      hosts: { 'xn--bcher-kva.test': ['127.0.0.1'] },
      source: { siteHost: 'bücher.test' },
    });
    const res = await run.fetch(`http://BÜCHER.test:${s.port}/`, 'html');
    expect(res.body.toString()).toBe('ok');
    expect(dns.calls).toContain('xn--bcher-kva.test');
    expect(s.seen.map((x) => x.host)).toEqual([`xn--bcher-kva.test:${s.port}`, `xn--bcher-kva.test:${s.port}`]);
  });
});

describe('the test-only loopback switch', () => {
  it('stays off without the token, even with likely-looking environment variables set', async () => {
    const names = ['META_LISTER_ALLOW_LOOPBACK', 'INVENTORY_FETCH_ALLOW_PRIVATE', 'ALLOW_LOOPBACK_FOR_TESTS', 'ALLOW_PRIVATE_HOSTS', 'NODE_ENV'];
    const saved = names.map((n) => [n, process.env[n]] as const);
    cleanups.push(() => {
      for (const [n, v] of saved) {
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      }
    });
    for (const n of names) process.env[n] = n === 'NODE_ENV' ? 'test' : '1';
    const s = await site({ '/': html('should never be read') });
    const dns = dnsStub({ 'dealer.test': ['127.0.0.1'] });
    const fetcher = createSafeFetcher({ contactUrl: CONTACT, resolver: dns.resolve, clock: new FakeClock() });
    const err = await failure(fetcher.startRun({ siteHost: 'dealer.test' }).fetch(`http://dealer.test:${s.port}/`, 'html'));
    expect(err.code).toBe('SSRF_BLOCKED');
    expect(s.seen).toEqual([]);
  });

  it('cannot be switched on by options read from stored settings', () => {
    for (const raw of [
      '{"allowLoopbackForTests": true}',
      '{"allowLoopbackForTests": "LOOPBACK_FOR_TESTS"}',
      '{"allowLoopbackForTests": {}}',
      '{"allowLoopbackForTests": {"description": "loopback-for-tests"}}',
    ]) {
      expect(() => createSafeFetcher({ contactUrl: CONTACT, ...(JSON.parse(raw) as object) }), raw).toThrow(/allowLoopbackForTests/);
    }
  });

  it('is not part of a stored source configuration, and a run ignores it if a caller passes it anyway', async () => {
    const stored = JSON.parse('{"siteHost":"dealer.test","extraHosts":[],"allowLoopbackForTests":true,"allowPrivateHosts":true}') as FetchSource;
    expect(() => parseFetchSource(stored)).toThrow();
    const s = await site({ '/': html('should never be read') });
    const dns = dnsStub({ 'dealer.test': ['127.0.0.1'] });
    const fetcher = createSafeFetcher({ contactUrl: CONTACT, resolver: dns.resolve, clock: new FakeClock() });
    const err = await failure(fetcher.startRun(stored).fetch(`http://dealer.test:${s.port}/`, 'html'));
    expect(err.code).toBe('SSRF_BLOCKED');
    expect(s.seen).toEqual([]);
  });

  it('parses a valid stored source and normalises its hosts', () => {
    expect(parseFetchSource({ siteHost: 'Dealer.TEST.', extraHosts: ['bücher.test', '*.Images.test'] })).toEqual({
      siteHost: 'dealer.test',
      extraHosts: ['xn--bcher-kva.test', '*.images.test'],
    });
    for (const bad of [{ siteHost: '' }, { siteHost: 'http://dealer.test/' }, { siteHost: 'dealer.test', extraHosts: ['a b'] }, {}]) {
      expect(() => parseFetchSource(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('opens loopback only: private, link-local and mapped addresses stay refused with the token', async () => {
    for (const answer of ['10.0.0.1', '169.254.169.254', '::ffff:127.0.0.1', '100.64.0.1', 'fc00::1']) {
      const { run } = await setup({ hosts: { 'dealer.test': [answer] }, options: { connectTimeoutMs: 200 } });
      expect((await failure(run.fetch('http://dealer.test/', 'html'))).code, answer).toBe('SSRF_BLOCKED');
    }
  });

  it('is used by no production module except the fetcher, and the fetcher reads no environment variables', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const rel = (f: string) => path.relative(process.cwd(), f).split(path.sep).join('/');
    const users = files(path.resolve('src'))
      .filter((f) => /LOOPBACK_FOR_TESTS|test-only(\.js)?['"]/.test(readFileSync(f, 'utf8')))
      .map(rel)
      .sort();
    expect(users).toEqual(['src/cloud/inventory/fetch/fetcher.ts', 'src/cloud/inventory/fetch/test-only.ts']);
    const envReaders = files(path.resolve('src/cloud/inventory/fetch')).filter((f) => /process\.env|process\[/.test(readFileSync(f, 'utf8')));
    expect(envReaders.map(rel)).toEqual([]);
  });
});

describe('allowed hosts', () => {
  it('refuses a URL whose host is not the site or one of its image hosts, without resolving it', async () => {
    const { run, dns } = await setup({ hosts: { 'other.test': ['127.0.0.1'] } });
    const err = await failure(run.fetch('http://other.test/', 'html'));
    expect(err.code).toBe('HOST_NOT_ALLOWED');
    expect(dns.count('other.test')).toBe(0);
  });

  it('follows a redirect to a configured image host and records the chain', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const { run, url, s } = await setup({
      routes: {
        '/photo/1': (req, res) => redirect(`http://cdn.test:${s.port}/img/1.jpg`)(req, res),
        '/img/1.jpg': reply(200, { 'content-type': 'image/jpeg' }, jpeg),
      },
    });
    const res = await run.fetchImage(url('/photo/1'), 'VIN1');
    expect(res.body.equals(jpeg)).toBe(true);
    expect(res.evidence.finalUrl).toBe(url('/img/1.jpg', 'cdn.test'));
    expect(res.evidence.redirectChain).toEqual([{ url: url('/photo/1'), status: 302, location: url('/img/1.jpg', 'cdn.test') }]);
  });

  it('refuses a redirect that leaves the allowed hosts and never contacts the new host', async () => {
    const { run, url, dns, s } = await setup({
      routes: { '/away': (req, res) => redirect(`http://elsewhere.test:${s.port}/`)(req, res) },
      hosts: { 'elsewhere.test': ['127.0.0.1'] },
    });
    const err = await failure(run.fetch(url('/away'), 'html'));
    expect(err.code).toBe('HOST_NOT_ALLOWED');
    expect(err.url).toBe(url('/', 'elsewhere.test'));
    expect(dns.count('elsewhere.test')).toBe(0);
  });

  it('matches a *. entry to subdomains only', async () => {
    const { run, s } = await setup({
      routes: { '/x.jpg': reply(200, { 'content-type': 'image/png' }, 'png') },
      hosts: { 'a.images.test': ['127.0.0.1'], 'images.test': ['127.0.0.1'], 'evilimages.test': ['127.0.0.1'] },
      source: { extraHosts: ['*.images.test'] },
    });
    expect((await run.fetchImage(`http://a.images.test:${s.port}/x.jpg`, 'V')).body.toString()).toBe('png');
    for (const host of ['images.test', 'evilimages.test']) {
      expect((await failure(run.fetchImage(`http://${host}:${s.port}/x.jpg`, 'V'))).code, host).toBe('HOST_NOT_ALLOWED');
    }
  });

  it('ignores case and a trailing dot in host names', async () => {
    const { run, s } = await setup({ routes: { '/': html('ok') } });
    expect((await run.fetch(`http://DEALER.test.:${s.port}/`, 'html')).body.toString()).toBe('ok');
    expect(s.seen.at(-1)?.host).toBe(`dealer.test:${s.port}`);
  });
});

describe('redirects', () => {
  const chain = (n: number): Record<string, Handler> => {
    const routes: Record<string, Handler> = {};
    for (let i = 0; i < n; i++) routes[`/r${i}`] = redirect(`/r${i + 1}`);
    routes[`/r${n}`] = html('end');
    return routes;
  };

  it('follows up to five redirects', async () => {
    const { run, url } = await setup({ routes: chain(5) });
    const res = await run.fetch(url('/r0'), 'html');
    expect(res.body.toString()).toBe('end');
    expect(res.evidence.redirectChain).toHaveLength(5);
    expect(res.evidence.finalUrl).toBe(url('/r5'));
  });

  it('stops at the sixth redirect without following it', async () => {
    const { run, url, s } = await setup({ routes: chain(6) });
    const err = await failure(run.fetch(url('/r0'), 'html'));
    expect(err.code).toBe('TOO_MANY_REDIRECTS');
    expect(s.pages()).toEqual(['/r0', '/r1', '/r2', '/r3', '/r4', '/r5']);
  });

  it('resolves relative and scheme-relative locations for 301, 303, 307 and 308', async () => {
    const { run, url, s } = await setup({
      routes: {
        '/a/start': redirect('next', 301),
        '/a/next': redirect('/c', 303),
        '/c': (req, res) => redirect(`//dealer.test:${s.port}/d`, 307)(req, res),
        '/d': redirect('/e?x=1', 308),
        '/e': html('done'),
      },
    });
    const res = await run.fetch(url('/a/start'), 'html');
    expect(res.body.toString()).toBe('done');
    expect(s.pages()).toEqual(['/a/start', '/a/next', '/c', '/d', '/e?x=1']);
  });

  it('treats a redirect without a Location header as an HTTP error', async () => {
    const { run, url } = await setup({ routes: { '/x': reply(302, {}) } });
    const err = await failure(run.fetch(url('/x'), 'html'));
    expect(err.code).toBe('HTTP_ERROR');
    expect(err.status).toBe(302);
  });

  it('checks robots.txt for every hop', async () => {
    const { run, url, s } = await setup({
      routes: { '/robots.txt': robots('User-agent: *\nDisallow: /private\n'), '/go': redirect('/private/1'), '/private/1': html('secret') },
    });
    expect((await failure(run.fetch(url('/go'), 'html'))).code).toBe('ROBOTS_DISALLOWED');
    expect(s.pages()).toEqual(['/go']);
  });
});

describe('robots.txt handling', () => {
  it('refuses a disallowed page without requesting it', async () => {
    const { run, url, s } = await setup({
      routes: { '/robots.txt': robots('User-agent: MetaListerInventoryBot\nDisallow: /used\n'), '/used/1': html('x'), '/new': html('y') },
    });
    expect((await failure(run.fetch(url('/used/1'), 'html'))).code).toBe('ROBOTS_DISALLOWED');
    expect((await run.fetch(url('/new'), 'html')).body.toString()).toBe('y');
    expect(s.pages()).toEqual(['/new']);
  });

  it('treats a missing robots.txt (404) and an unavailable one (401, 403) as allow-all', async () => {
    for (const status of [404, 401, 403]) {
      const { run, url } = await setup({ routes: { '/robots.txt': reply(status, { 'content-type': 'text/plain' }, 'no'), '/': html('ok') } });
      expect((await run.fetch(url('/'), 'html')).body.toString(), String(status)).toBe('ok');
    }
  });

  it('treats a 5xx robots.txt as disallow-all for the rest of the run, without asking again', async () => {
    const { run, url, s, fetcher } = await setup({ routes: { '/robots.txt': reply(500, {}, 'oops'), '/': html('x'), '/other': html('y') } });
    const err = await failure(run.fetch(url('/'), 'html'));
    expect(err.code).toBe('ROBOTS_DISALLOWED');
    expect(err.cause).toMatchObject({ code: 'HTTP_ERROR', status: 500 });
    const asked = s.robotsHits();
    expect((await failure(run.fetch(url('/other'), 'html'))).code).toBe('ROBOTS_DISALLOWED');
    expect(s.robotsHits()).toBe(asked);
    expect(s.pages()).toEqual([]);
    // The next run asks again: a server error is not remembered past the run.
    await failure(fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html'));
    expect(s.robotsHits()).toBeGreaterThan(asked);
  });

  it('treats an unreachable robots.txt as disallow-all', async () => {
    const closed = createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const { run } = await setup();
    const err = await failure(run.fetch(`http://dealer.test:${port}/`, 'html'));
    expect(err.code).toBe('ROBOTS_DISALLOWED');
    expect(err.cause).toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('treats a 429 robots.txt as disallow-all rather than allow-all', async () => {
    const { run, url, s } = await setup({ routes: { '/robots.txt': reply(429, {}), '/': html('x') } });
    expect((await failure(run.fetch(url('/'), 'html'))).code).toBe('ROBOTS_DISALLOWED');
    expect(s.pages()).toEqual([]);
  });

  it('caches robots.txt per host across runs for the configured TTL', async () => {
    const { url, s, fetcher, clock } = await setup({ routes: { '/': html('x') }, options: { robotsTtlMs: 60_000 } });
    await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html');
    clock.advance(50_000);
    await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html');
    expect(s.robotsHits()).toBe(1);
    clock.advance(20_000);
    await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html');
    expect(s.robotsHits()).toBe(2);
  });

  it('keeps robots.txt for 24 hours by default', async () => {
    const { url, s, fetcher, clock } = await setup({ routes: { '/': html('x') } });
    await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html');
    clock.advance(23 * 3600_000);
    await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html');
    expect(s.robotsHits()).toBe(1);
    clock.advance(2 * 3600_000);
    await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/'), 'html');
    expect(s.robotsHits()).toBe(2);
  });

  it('shares one robots.txt request between concurrent fetches to a host', async () => {
    const { run, url, s } = await setup({ routes: { '/a': html('a'), '/b': html('b'), '/c': html('c') } });
    await Promise.all(['/a', '/b', '/c'].map((p) => run.fetch(url(p), 'html')));
    expect(s.robotsHits()).toBe(1);
  });
});

describe('identification', () => {
  it('sends an honest User-Agent with the contact URL on robots.txt and pages, and no browser headers', async () => {
    const { run, url, s } = await setup({ routes: { '/': html('ok') } });
    await run.fetch(url('/'), 'html');
    expect(s.seen.map((x) => x.path)).toEqual(['/robots.txt', '/']);
    for (const seen of s.seen) {
      expect(seen.headers['user-agent']).toBe(UA);
      expect(Object.keys(seen.headers).filter((h) => h.startsWith('sec-') || h === 'cookie' || h === 'referer')).toEqual([]);
    }
  });

  it('refuses a contact URL that is not an http(s) address or would break the header', () => {
    for (const contactUrl of ['', 'mailto:bot@dreidas.example', 'javascript:1', 'https://x.example/a b', 'https://x.example/(bot)', 'https://x.example/\r\nX-Evil: 1']) {
      expect(() => createSafeFetcher({ contactUrl }), JSON.stringify(contactUrl)).toThrow(/contactUrl/);
    }
  });
});

describe('rate limits', () => {
  const times = (s: Site) => s.seen.map((x) => x.at - START);

  it('waits at least 2 seconds between requests to one host', async () => {
    const { run, url, s } = await setup({ routes: { '/a': html('a'), '/b': html('b'), '/c': html('c') } });
    for (const p of ['/a', '/b', '/c']) await run.fetch(url(p), 'html');
    expect(times(s)).toEqual([0, 2000, 4000, 6000]);
  });

  it('waits for Crawl-delay when it is longer than the minimum interval, and keeps the minimum when it is shorter', async () => {
    const slow = await setup({ routes: { '/robots.txt': robots('User-agent: *\nCrawl-delay: 5\n'), '/a': html('a'), '/b': html('b') } });
    for (const p of ['/a', '/b']) await slow.run.fetch(slow.url(p), 'html');
    expect(times(slow.s)).toEqual([0, 5000, 10000]);
    const fast = await setup({ routes: { '/robots.txt': robots('User-agent: *\nCrawl-delay: 0.5\n'), '/a': html('a'), '/b': html('b') } });
    for (const p of ['/a', '/b']) await fast.run.fetch(fast.url(p), 'html');
    expect(times(fast.s)).toEqual([0, 2000, 4000]);
  });

  it('does not make one host wait for another', async () => {
    const { run, url, s } = await setup({ routes: { '/': html('page'), '/img.png': reply(200, { 'content-type': 'image/png' }, 'png') } });
    await run.fetch(url('/'), 'html');
    await run.fetchImage(url('/img.png', 'cdn.test'), 'V');
    expect(s.seen.map((x) => [x.host.split(':')[0], x.path, x.at - START])).toEqual([
      ['dealer.test', '/robots.txt', 0],
      ['dealer.test', '/', 2000],
      ['cdn.test', '/robots.txt', 2000],
      ['cdn.test', '/img.png', 4000],
    ]);
  });

  const png = reply(200, { 'content-type': 'image/png' }, 'png');
  const where = (s: Site) => s.seen.map((x) => [x.host.split(':')[0], x.path, x.at - START]);
  /** Answers by the Host header, so the photo host can have a robots.txt of its own. */
  const byHost =
    (hosts: Record<string, Handler>): Handler =>
    (req, res) =>
      hosts[(req.headers.host ?? '').split(':')[0]!]!(req, res);

  it('reads an extra (photo) host at the run\'s extraHostIntervalMs; the site host keeps its own interval, also for a photo stored there', async () => {
    const { run, url, s } = await setup({
      routes: { '/a': html('a'), '/b': html('b'), '/1.png': png, '/2.png': png, '/3.png': png, '/own.png': png },
      source: { extraHostIntervalMs: 500 },
    });
    await run.fetch(url('/a'), 'html');
    for (const n of [1, 2, 3]) await run.fetchImage(url(`/${n}.png`, 'cdn.test'), 'V');
    await run.fetchImage(url('/own.png'), 'V');
    await run.fetch(url('/b'), 'html');
    expect(where(s)).toEqual([
      ['dealer.test', '/robots.txt', 0],
      ['dealer.test', '/a', 2000],
      ['cdn.test', '/robots.txt', 2000],
      ['cdn.test', '/1.png', 2500],
      ['cdn.test', '/2.png', 3000],
      ['cdn.test', '/3.png', 3500],
      // The site's own host: 2 seconds after its last request, whatever the run says about photo hosts.
      ['dealer.test', '/own.png', 4000],
      ['dealer.test', '/b', 6000],
    ]);
  });

  it('a Crawl-delay or a Retry-After from the photo host still wins over extraHostIntervalMs when it is longer', async () => {
    const { run, url, s } = await setup({
      routes: {
        '/robots.txt': byHost({ 'dealer.test': robots('User-agent: *\nAllow: /\n'), 'cdn.test': robots('User-agent: *\nCrawl-delay: 3\n') }),
        '/1.png': png,
        '/2.png': png,
      },
      source: { extraHostIntervalMs: 500 },
    });
    for (const n of [1, 2]) await run.fetchImage(url(`/${n}.png`, 'cdn.test'), 'V');
    expect(where(s)).toEqual([
      ['cdn.test', '/robots.txt', 0],
      ['cdn.test', '/1.png', 3000],
      ['cdn.test', '/2.png', 6000],
    ]);

    const busy = await setup({ routes: { '/1.png': sequence(reply(429, { 'retry-after': '7' }), png), '/2.png': png }, source: { extraHostIntervalMs: 500 } });
    for (const n of [1, 2]) await busy.run.fetchImage(busy.url(`/${n}.png`, 'cdn.test'), 'V');
    expect(where(busy.s)).toEqual([
      ['cdn.test', '/robots.txt', 0],
      ['cdn.test', '/1.png', 500],
      ['cdn.test', '/1.png', 7500],
      ['cdn.test', '/2.png', 8000],
    ]);
  });

  it('a wildcard extra host gets the interval too; without extraHostIntervalMs an extra host is paced like the site', async () => {
    const wild = await setup({
      routes: { '/1.png': png, '/2.png': png },
      hosts: { 'a.images.test': ['127.0.0.1'] },
      source: { extraHosts: ['*.images.test'], extraHostIntervalMs: 250 },
    });
    for (const n of [1, 2]) await wild.run.fetchImage(wild.url(`/${n}.png`, 'a.images.test'), 'V');
    expect(times(wild.s)).toEqual([0, 250, 500]);

    const plain = await setup({ routes: { '/1.png': png, '/2.png': png } });
    for (const n of [1, 2]) await plain.run.fetchImage(plain.url(`/${n}.png`, 'cdn.test'), 'V');
    expect(times(plain.s)).toEqual([0, 2000, 4000]);
  });

  it('refuses an extraHostIntervalMs outside 250 to 10000 ms, at run start and in a stored source', async () => {
    const { fetcher } = await setup();
    for (const bad of [0, 100, 249, 10_001, Number.NaN, '500' as unknown as number]) {
      expect(() => fetcher.startRun({ siteHost: 'dealer.test', extraHosts: ['cdn.test'], extraHostIntervalMs: bad }), String(bad)).toThrow(/extraHostIntervalMs/);
      expect(() => parseFetchSource({ siteHost: 'dealer.test', extraHostIntervalMs: bad }), String(bad)).toThrow();
    }
    expect(parseFetchSource({ siteHost: 'dealer.test', extraHosts: ['cdn.test'], extraHostIntervalMs: 500 })).toEqual({
      siteHost: 'dealer.test',
      extraHosts: ['cdn.test'],
      extraHostIntervalMs: 500,
    });
  });

  function slowPage(tracker: { now: number; max: number }): Handler {
    return (_req, res) => {
      tracker.now++;
      tracker.max = Math.max(tracker.max, tracker.now);
      setTimeout(() => {
        tracker.now--;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('ok');
      }, 40);
    };
  }

  it('keeps one request in flight per host', async () => {
    const tracker = { now: 0, max: 0 };
    const { run, url } = await setup({ routes: { '/p': slowPage(tracker) } });
    await Promise.all([1, 2, 3, 4, 5].map((n) => run.fetch(url(`/p?n=${n}`), 'html')));
    expect(tracker.max).toBe(1);
  });

  it('caps concurrent requests across hosts', async () => {
    const tracker = { now: 0, max: 0 };
    const hosts = ['h1.test', 'h2.test', 'h3.test', 'h4.test'];
    const { fetcher, s } = await setup({
      routes: { '/p': slowPage(tracker) },
      hosts: Object.fromEntries(hosts.map((h) => [h, ['127.0.0.1']])),
      options: { globalConcurrency: 2 },
    });
    const run = fetcher.startRun({ siteHost: 'h1.test', extraHosts: hosts });
    await Promise.all(hosts.map((h) => run.fetch(`http://${h}:${s.port}/p`, 'html')));
    expect(tracker.max).toBe(2);
  });

  it('honours Retry-After seconds on 429 and then tries again', async () => {
    const { run, url, s } = await setup({ routes: { '/busy': sequence(reply(429, { 'retry-after': '7' }), html('free')) } });
    expect((await run.fetch(url('/busy'), 'html')).body.toString()).toBe('free');
    expect(times(s)).toEqual([0, 2000, 9000]);
  });

  it('honours an HTTP-date Retry-After on 503', async () => {
    const { run, url, s } = await setup({
      routes: { '/busy': sequence(reply(503, { 'retry-after': new Date(START + 2000 + 9000).toUTCString() }), html('free')) },
    });
    expect((await run.fetch(url('/busy'), 'html')).body.toString()).toBe('free');
    expect(times(s)).toEqual([0, 2000, 11000]);
  });

  it('gives up at once when Retry-After is longer than the bound', async () => {
    const { run, url, s, clock } = await setup({ routes: { '/busy': reply(429, { 'retry-after': '3600' }) } });
    const err = await failure(run.fetch(url('/busy'), 'html'));
    expect(err).toMatchObject({ code: 'HTTP_ERROR', status: 429 });
    expect(s.pages()).toEqual(['/busy']);
    expect(Math.max(...clock.sleeps)).toBeLessThan(3600_000);
  });

  it('does not retry a 429 without Retry-After', async () => {
    const { run, url, s } = await setup({ routes: { '/busy': reply(429, {}) } });
    expect(await failure(run.fetch(url('/busy'), 'html'))).toMatchObject({ code: 'HTTP_ERROR', status: 429 });
    expect(s.pages()).toEqual(['/busy']);
  });
});

describe('retries', () => {
  it('retries a 5xx twice and succeeds on the third try', async () => {
    const { run, url, s } = await setup({ routes: { '/flaky': sequence(reply(500, {}), reply(502, {}), html('ok')) } });
    expect((await run.fetch(url('/flaky'), 'html')).body.toString()).toBe('ok');
    expect(s.pages()).toEqual(['/flaky', '/flaky', '/flaky']);
  });

  it('stops after two retries', async () => {
    const { run, url, s } = await setup({ routes: { '/down': reply(500, {}) } });
    expect(await failure(run.fetch(url('/down'), 'html'))).toMatchObject({ code: 'HTTP_ERROR', status: 500 });
    expect(s.pages()).toEqual(['/down', '/down', '/down']);
  });

  it('retries a dropped connection', async () => {
    const { run, url, s } = await setup({ routes: { '/drop': sequence(drop, drop, html('ok')) } });
    expect((await run.fetch(url('/drop'), 'html')).body.toString()).toBe('ok');
    expect(s.pages()).toEqual(['/drop', '/drop', '/drop']);
    const again = await setup({ routes: { '/drop': drop } });
    expect((await failure(again.run.fetch(again.url('/drop'), 'html'))).code).toBe('NETWORK_ERROR');
    expect(again.s.pages()).toHaveLength(3);
  });

  it('turns a connect that fails at once (ENOBUFS) into NETWORK_ERROR, never an uncaught exception', async () => {
    const { run, url, s } = await setup({ routes: { '/page': html('ok') } });
    const refused = failConnectsTo(s.port);
    const { result: err, uncaught } = await uncaughtDuring(() => failure(run.fetch(url('/page'), 'html')));
    expect(uncaught).toEqual([]);
    // robots.txt is asked for first; it cannot be reached, so the site is disallow-all and the page is not requested.
    expect(err.code).toBe('ROBOTS_DISALLOWED');
    expect(err.cause).toMatchObject({ code: 'NETWORK_ERROR', detail: expect.stringContaining('ENOBUFS') });
    expect(refused.attempts()).toBe(3);
    expect(s.seen).toEqual([]);
  });

  it('turns a failed connect over https into NETWORK_ERROR as well', async () => {
    const { run, s } = await setup();
    const refused = failConnectsTo(s.port, 'EADDRNOTAVAIL');
    const { result: err, uncaught } = await uncaughtDuring(() => failure(run.fetch(`https://dealer.test:${s.port}/page`, 'html')));
    expect(uncaught).toEqual([]);
    expect(err.cause).toMatchObject({ code: 'NETWORK_ERROR', detail: expect.stringContaining('EADDRNOTAVAIL') });
    expect(refused.attempts()).toBe(3);
  });

  it('never retries a 4xx', async () => {
    const { run, url, s } = await setup({ routes: { '/gone': reply(410, {}), '/missing': reply(404, {}) } });
    expect(await failure(run.fetch(url('/gone'), 'html'))).toMatchObject({ code: 'HTTP_ERROR', status: 410 });
    expect(await failure(run.fetch(url('/missing'), 'html'))).toMatchObject({ code: 'HTTP_ERROR', status: 404 });
    expect(s.pages()).toEqual(['/gone', '/missing']);
  });
});

describe('time and size limits', () => {
  it('gives up when the connection is not set up within the connect timeout', async () => {
    // A TCP server that never answers the TLS handshake: the connection never becomes usable.
    const held: Socket[] = [];
    const silent = createNetServer((socket) => {
      held.push(socket);
      socket.on('error', () => {});
    });
    const port = await listen(silent);
    cleanups.push(() => {
      for (const socket of held) socket.destroy();
      return new Promise<void>((resolve) => silent.close(() => resolve()));
    });
    const { run } = await setup({ hosts: { 'slow.test': ['127.0.0.1'] }, options: { connectTimeoutMs: 200, totalTimeoutMs: 5000 }, source: { siteHost: 'slow.test' } });
    const started = performance.now();
    const err = await failure(run.fetch(`https://slow.test:${port}/`, 'html'));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(err.code).toBe('ROBOTS_DISALLOWED');
    expect(err.cause).toMatchObject({ code: 'TIMEOUT', detail: expect.stringMatching(/connect/) });
  });

  it('gives up when the whole response takes longer than the total timeout', async () => {
    const trickle: Handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      const timer = setInterval(() => res.write('<p>'), 50);
      res.on('close', () => clearInterval(timer));
    };
    const { run, url } = await setup({ routes: { '/slow': trickle }, options: { totalTimeoutMs: 300 } });
    const started = performance.now();
    expect((await failure(run.fetch(url('/slow'), 'html'))).code).toBe('TIMEOUT');
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('accepts an HTML page of exactly 5 MiB and refuses one byte more, counted after decompression', async () => {
    const { run, url } = await setup({
      routes: {
        '/exact': html(Buffer.alloc(5 * MiB, 'a')),
        '/bomb': html(gzipSync(Buffer.alloc(5 * MiB + 1, 'a')), 200, { 'content-encoding': 'gzip' }),
        '/plain': html(Buffer.alloc(5 * MiB + 1, 'a')),
      },
    });
    expect((await run.fetch(url('/exact'), 'html')).evidence.byteLength).toBe(5 * MiB);
    expect((await failure(run.fetch(url('/bomb'), 'html'))).code).toBe('TOO_LARGE');
    expect((await failure(run.fetch(url('/plain'), 'html'))).code).toBe('TOO_LARGE');
  });

  it('refuses brotli and deflate bombs for JSON over 5 MiB', async () => {
    const big = Buffer.alloc(6 * MiB, ' ');
    const { run, url } = await setup({
      routes: {
        '/br.json': reply(200, { 'content-type': 'application/json', 'content-encoding': 'br' }, brotliCompressSync(big)),
        '/deflate.json': reply(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' }, deflateSync(big)),
        '/small.json': reply(200, { 'content-type': 'application/json', 'content-encoding': 'br' }, brotliCompressSync('{"ok":true}')),
      },
    });
    expect((await failure(run.fetch(url('/br.json'), 'json'))).code).toBe('TOO_LARGE');
    expect((await failure(run.fetch(url('/deflate.json'), 'json'))).code).toBe('TOO_LARGE');
    expect((await run.fetch(url('/small.json'), 'json')).body.toString()).toBe('{"ok":true}');
  });

  it('allows sitemaps and images up to 10 MiB', async () => {
    const gz = (n: number) => gzipSync(Buffer.alloc(n, 'x'));
    const { run, url } = await setup({
      routes: {
        '/six.xml': reply(200, { 'content-type': 'application/xml', 'content-encoding': 'gzip' }, gz(6 * MiB)),
        '/big.xml': reply(200, { 'content-type': 'application/xml', 'content-encoding': 'gzip' }, gz(10 * MiB + 1)),
        '/six.jpg': reply(200, { 'content-type': 'image/jpeg', 'content-encoding': 'gzip' }, gz(6 * MiB)),
        '/big.jpg': reply(200, { 'content-type': 'image/jpeg', 'content-encoding': 'gzip' }, gz(10 * MiB + 1)),
      },
    });
    expect((await run.fetch(url('/six.xml'), 'sitemap')).evidence.byteLength).toBe(6 * MiB);
    expect((await failure(run.fetch(url('/big.xml'), 'sitemap'))).code).toBe('TOO_LARGE');
    expect((await run.fetchImage(url('/six.jpg'), 'V')).evidence.byteLength).toBe(6 * MiB);
    expect((await failure(run.fetchImage(url('/big.jpg'), 'V'))).code).toBe('TOO_LARGE');
  });

  it('unpacks a gzip-file sitemap within the same limit', async () => {
    const { run, url } = await setup({
      routes: {
        '/sitemap.xml.gz': reply(200, { 'content-type': 'application/gzip' }, gzipSync('<urlset></urlset>')),
        '/bomb.xml.gz': reply(200, { 'content-type': 'application/x-gzip' }, gzipSync(Buffer.alloc(10 * MiB + 1))),
      },
    });
    expect((await run.fetch(url('/sitemap.xml.gz'), 'sitemap')).body.toString()).toBe('<urlset></urlset>');
    expect((await failure(run.fetch(url('/bomb.xml.gz'), 'sitemap'))).code).toBe('TOO_LARGE');
  });

  it('refuses a content encoding it cannot decode', async () => {
    const { run, url } = await setup({ routes: { '/z': html('x', 200, { 'content-encoding': 'zstd' }) } });
    expect((await failure(run.fetch(url('/z'), 'html'))).code).toBe('BAD_CONTENT_TYPE');
  });
});

describe('content types', () => {
  it('accepts only the media types listed for each kind', async () => {
    const cases: Array<[kind: 'html' | 'json' | 'sitemap' | 'image', type: string | null, ok: boolean]> = [
      ['html', 'text/html; charset=utf-8', true],
      ['html', 'application/xhtml+xml', true],
      ['html', 'application/json', false],
      ['html', null, false],
      ['json', 'application/json', true],
      ['json', 'application/ld+json', true],
      ['json', 'text/plain', false],
      ['sitemap', 'application/xml', true],
      ['sitemap', 'text/xml; charset=utf-8', true],
      ['sitemap', 'text/html', false],
      ['image', 'image/jpeg', true],
      ['image', 'image/webp', true],
      ['image', 'image/svg+xml', false],
      ['image', 'text/html', false],
    ];
    const routes: Record<string, Handler> = {};
    cases.forEach(([, type], i) => {
      routes[`/c${i}`] = reply(200, type ? { 'content-type': type } : {}, 'body');
    });
    const { run, url } = await setup({ routes });
    for (const [i, [kind, type, ok]] of cases.entries()) {
      const p = kind === 'image' ? run.fetchImage(url(`/c${i}`), 'V') : run.fetch(url(`/c${i}`), kind);
      if (ok) expect((await p).body.toString(), `${kind} ${type}`).toBe('body');
      else expect((await failure(p)).code, `${kind} ${type}`).toBe('BAD_CONTENT_TYPE');
    }
  });
});

describe('budgets', () => {
  it('stops a run after its page budget, without another request', async () => {
    const { run, url, s } = await setup({ routes: { '/p': html('ok') }, source: { pageBudget: 3 } });
    for (let i = 0; i < 3; i++) await run.fetch(url(`/p?i=${i}`), 'html');
    expect((await failure(run.fetch(url('/p?i=3'), 'html'))).code).toBe('PAGE_BUDGET_EXCEEDED');
    expect(s.pages()).toHaveLength(3);
  });

  it('allows 500 pages per run by default', async () => {
    const { run, url, s } = await setup({ routes: { '/p': html('ok') } });
    for (let i = 0; i < 500; i++) await run.fetch(url(`/p?i=${i}`), 'html');
    expect((await failure(run.fetch(url('/p?i=500'), 'html'))).code).toBe('PAGE_BUDGET_EXCEEDED');
    expect(s.pages()).toHaveLength(500);
  });

  it('caps images at 20 per vehicle by default, each vehicle separately, outside the page budget', async () => {
    const { run, url, s } = await setup({ routes: { '/i.png': reply(200, { 'content-type': 'image/png' }, 'png'), '/p': html('ok') }, source: { pageBudget: 1 } });
    for (let i = 0; i < 20; i++) await run.fetchImage(url(`/i.png?n=${i}`), 'VIN-A');
    expect((await failure(run.fetchImage(url('/i.png?n=20'), 'VIN-A'))).code).toBe('PAGE_BUDGET_EXCEEDED');
    expect((await run.fetchImage(url('/i.png?n=0'), 'VIN-B')).body.toString()).toBe('png');
    expect((await run.fetch(url('/p'), 'html')).body.toString()).toBe('ok');
    expect(s.pages()).toHaveLength(22);
  });
});

describe('access controls and bot challenges', () => {
  const challenge = '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>';

  it('reports 401 and 403 as ACCESS_DENIED and keeps fetching the host', async () => {
    const { run, url, s } = await setup({ routes: { '/staff': html('login', 401), '/private': html('no', 403), '/': html('ok') } });
    expect((await failure(run.fetch(url('/staff'), 'html'))).code).toBe('ACCESS_DENIED');
    expect((await failure(run.fetch(url('/private'), 'html'))).code).toBe('ACCESS_DENIED');
    expect((await run.fetch(url('/'), 'html')).body.toString()).toBe('ok');
    expect(s.pages()).toEqual(['/staff', '/private', '/']);
  });

  it('stops the host for the rest of the run on a cf-mitigated challenge header', async () => {
    const { run, url, s, fetcher } = await setup({
      routes: { '/': html('blocked', 403, { 'cf-mitigated': 'challenge' }), '/other': html('page'), '/i.png': reply(200, { 'content-type': 'image/png' }, 'png') },
    });
    expect((await failure(run.fetch(url('/'), 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect((await failure(run.fetch(url('/other'), 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect(s.pages()).toEqual(['/']);
    expect((await run.fetchImage(url('/i.png', 'cdn.test'), 'V')).body.toString()).toBe('png');
    expect((await fetcher.startRun({ siteHost: 'dealer.test' }).fetch(url('/other'), 'html')).body.toString()).toBe('page');
  });

  it('spots a challenge page by its markers in a small HTML body, whatever the status, and does not retry it', async () => {
    const { run, url, s } = await setup({
      routes: {
        '/a': html(challenge),
        '/b': html('<html><script src="https://geo.captcha-delivery.com/captcha/"></script></html>', 503),
        '/c': html('waf', 405, { 'x-amzn-waf-action': 'captcha' }),
      },
      hosts: { 'b.test': ['127.0.0.1'], 'c.test': ['127.0.0.1'] },
      source: { extraHosts: ['b.test', 'c.test'] },
    });
    expect((await failure(run.fetch(url('/a'), 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect((await failure(run.fetch(url('/b', 'b.test'), 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect((await failure(run.fetch(url('/c', 'c.test'), 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect(s.pages()).toEqual(['/a', '/b', '/c']);
  });

  it('does not flag a large ordinary page that merely mentions a marker', async () => {
    const page = `<html><body><p>${'Our inventory. '.repeat(20_000)}</p><p>window._cf_chl_opt</p></body></html>`;
    const { run, url } = await setup({ routes: { '/': html(page) } });
    expect((await run.fetch(url('/'), 'html')).body.toString()).toBe(page);
  });

  it('does not flag an ordinary small page carrying the bot-detection script Cloudflare adds to every page', async () => {
    const page = '<html><body><h1>2019 Example Sedan</h1><script>(function(){var s=document.createElement("script");s.src="/cdn-cgi/challenge-platform/scripts/jsd/main.js";})();</script></body></html>';
    const { run, url } = await setup({ routes: { '/': html(page) } });
    expect((await run.fetch(url('/'), 'html')).body.toString()).toBe(page);
  });

  it('spots a challenge served in place of JSON', async () => {
    const { run, url, s } = await setup({ routes: { '/api/stock.json': html(challenge) } });
    expect((await failure(run.fetch(url('/api/stock.json'), 'json'))).code).toBe('BLOCKED_BY_SITE');
    expect(s.pages()).toEqual(['/api/stock.json']);
  });

  it('spots a challenge served in place of robots.txt and never requests the page', async () => {
    const { run, url, s } = await setup({ routes: { '/robots.txt': html(challenge, 403), '/': html('ok') } });
    expect((await failure(run.fetch(url('/'), 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect(s.robotsHits()).toBe(1);
    expect(s.pages()).toEqual([]);
  });
});

describe('evidence', () => {
  it('records requested and final URL, redirect chain, status, selected headers, time, size and sha256', async () => {
    const { run, url } = await setup({
      routes: {
        '/start': redirect('/final', 301),
        '/final': reply(
          200,
          { 'content-type': 'text/html', 'content-length': '14', etag: '"v1"', 'last-modified': 'Tue, 10 Nov 2026 08:00:00 GMT', 'set-cookie': 'session=secret', 'x-other': 'y' },
          'Inventory page',
        ),
      },
    });
    const { evidence, contentType } = await run.fetch(url('/start'), 'html');
    expect(contentType).toBe('text/html');
    expect(evidence).toEqual({
      requestedUrl: url('/start'),
      finalUrl: url('/final'),
      redirectChain: [{ url: url('/start'), status: 301, location: url('/final') }],
      status: 200,
      // Node adds the Date header itself, so only its presence is checked.
      headers: { 'content-type': 'text/html', etag: '"v1"', 'last-modified': 'Tue, 10 Nov 2026 08:00:00 GMT', 'content-length': '14', date: expect.any(String) },
      fetchedAt: '2026-11-11T09:00:04.000Z',
      byteLength: 14,
      sha256: sha256('Inventory page'),
      remoteAddress: '127.0.0.1',
    });
  });
});
