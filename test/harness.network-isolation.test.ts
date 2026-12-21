import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { CATCH_ALL, isolatedArgs, isIsolated } from './setup/network-isolation.js';

// Owner, 2026-11-19: simulated tests must never reach production Facebook, and the isolation must fail closed. The
// live checks below use example.com (IANA-reserved, harmless) as the "real host", never www.facebook.com, so a broken
// guard makes a test fail without this machine contacting Facebook.
const REAL_HOST = 'https://example.com/';
const NOT_RESOLVED = /ERR_NAME_NOT_RESOLVED/;

let server: Server;
let port = 0;
beforeAll(async () => {
  server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>local</title>ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('test network isolation: the launch arguments', () => {
  it('is a setup file of the repo vitest config, and it has wrapped this process\'s chromium', () => {
    expect(readFileSync('vitest.config.ts', 'utf8')).toContain("'test/setup/network-isolation.ts'");
    expect(isIsolated(chromium)).toBe(true);
  });

  it('a launch with no rules of its own gets the catch-all and --no-proxy-server', () => {
    expect(isolatedArgs(['--window-position=0,0'])).toEqual([
      '--window-position=0,0',
      `--host-resolver-rules=${CATCH_ALL}`,
      '--no-proxy-server',
    ]);
    expect(CATCH_ALL).toBe('MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1');
  });

  it('a test mapping that already ends in a catch-all is kept as it is', () => {
    const own = ['--no-proxy-server', '--host-resolver-rules=MAP www.facebook.com 127.0.0.1:4000, MAP * ~NOTFOUND, EXCLUDE localhost'];
    expect(isolatedArgs(own)).toEqual(own);
  });

  it('a test mapping without a catch-all gets one appended, so a name the test did not map fails to resolve', () => {
    expect(isolatedArgs(['--host-resolver-rules=MAP dealer.test 127.0.0.1:5000'])).toEqual([
      `--host-resolver-rules=MAP dealer.test 127.0.0.1:5000, ${CATCH_ALL}`,
      '--no-proxy-server',
    ]);
  });

  it('when a switch is given twice, the last one (the one Chromium uses) is the one checked', () => {
    const args = isolatedArgs(['--host-resolver-rules=MAP * ~NOTFOUND', '--host-resolver-rules=MAP a.test 127.0.0.1:1']);
    expect(args[1]).toBe(`--host-resolver-rules=MAP a.test 127.0.0.1:1, ${CATCH_ALL}`);
  });

  it('any proxy is refused, also one on this machine, because a proxy looks names up past the rules (review of 17ffa43)', async () => {
    for (const args of [['--proxy-server=127.0.0.1:3128'], ['--proxy-server=10.0.0.5:3128'], ['--proxy-pac-url=http://127.0.0.1/p.pac'], ['--proxy-auto-detect']]) {
      expect(() => isolatedArgs(args), args[0]).toThrow(/may not use a proxy/);
    }
    expect(() => isolatedArgs([], { proxy: { server: 'http://localhost:3128' } })).toThrow(/may not use a proxy/);
    await expect(chromium.launch({ proxy: { server: 'http://proxy.example.com:8080' } })).rejects.toThrow(/may not use a proxy/);
  });

  it('a test rule that lets a real host resolve is refused: EXCLUDE of a real host, or MAP to a remote address (review of 17ffa43)', async () => {
    // Chromium applies EXCLUDE before any MAP, so this pair would let www.facebook.com resolve for real.
    expect(() => isolatedArgs(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE www.facebook.com'])).toThrow(/only localhost may be excluded/);
    expect(() => isolatedArgs(['--host-resolver-rules=MAP www.facebook.com 157.240.1.35, MAP * ~NOTFOUND'])).toThrow(/other than this machine/);
    expect(() => isolatedArgs(['--host-resolver-rules=MAP dealer.test real.example.com:443'])).toThrow(/other than this machine/);
    expect(() => isolatedArgs(['--host-resolver-rules=MAP dealer.test'])).toThrow(/other than this machine/);
    expect(() => isolatedArgs(['--host-resolver-rules=REWRITE a b'])).toThrow(/not one this guard understands/);
    // The shapes the repo's fakes use stay allowed.
    expect(() => isolatedArgs(['--host-resolver-rules=MAP www.facebook.com 127.0.0.1:4000, MAP *.cdn.test [::1]:9, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'])).not.toThrow();
    await expect(chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE example.com'] })).rejects.toThrow(/only localhost may be excluded/);
  });
});

describe('test network isolation: other switch prefixes (review of mrg-netiso-harden)', () => {
  it('a single dash or a slash prefix is read as the same switch: proxies are refused, rules are checked', () => {
    for (const p of ['-', '/', '--']) {
      expect(() => isolatedArgs([`${p}proxy-server=10.0.0.5:3128`]), p).toThrow(/may not use a proxy/);
      expect(() => isolatedArgs([`${p}proxy-pac-url=http://127.0.0.1/p.pac`]), p).toThrow(/may not use a proxy/);
      expect(() => isolatedArgs([`${p}proxy-auto-detect`]), p).toThrow(/may not use a proxy/);
      expect(() => isolatedArgs([`${p}host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE www.facebook.com`]), p).toThrow(/only localhost may be excluded/);
    }
  });

  it('a rule written with another prefix keeps its place and gets the catch-all, in the -- form', () => {
    const args = isolatedArgs(['-host-resolver-rules=MAP a.test 127.0.0.1:1']);
    expect(args).toEqual([`--host-resolver-rules=MAP a.test 127.0.0.1:1, ${CATCH_ALL}`, '--no-proxy-server']);
    expect(isolatedArgs(['/host-resolver-rules=MAP a.test 127.0.0.1:1'])[0]).toBe(`--host-resolver-rules=MAP a.test 127.0.0.1:1, ${CATCH_ALL}`);
  });
});

describe('test network isolation: real browsers (headless Chromium)', () => {
  it('chromium.launch with no flags of its own cannot resolve a real host name, and loopback still loads', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await expect(page.goto(REAL_HOST, { timeout: 15_000 })).rejects.toThrow(NOT_RESOLVED);
      const fresh = await browser.newPage(); // the failed load's error page can still be settling on the first one
      const local = await fresh.goto(`http://localhost:${port}/`, { timeout: 15_000 });
      expect(local?.status()).toBe(200);
    } finally {
      await browser.close();
    }
  });

  it('a route-fulfilled 302 to a real host (how inb-1\'s test runs reached facebook.com) fails to resolve', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      await context.route('https://fixture.invalid/**', (route) => route.fulfill({ status: 302, headers: { location: REAL_HOST } }));
      const page = await context.newPage();
      await expect(page.goto('https://fixture.invalid/start', { timeout: 15_000 })).rejects.toThrow(NOT_RESOLVED);
    } finally {
      await browser.close();
    }
  });

  it('launchPersistentContext is isolated the same way', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-netiso-'));
    const context = await chromium.launchPersistentContext(dir, { headless: true });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await expect(page.goto(REAL_HOST, { timeout: 15_000 })).rejects.toThrow(NOT_RESOLVED);
    } finally {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
