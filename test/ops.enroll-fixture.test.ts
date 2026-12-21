import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';

const FIXTURE = path.resolve('ops/testing/enroll-testmarket-fixture.mjs');
const SELLER = { username: 'fixture.seller', password: 'fixture-test-password-1' }; // TEST data for our own testmarket
let tm: TestmarketServer;
let other: Server;
let otherUrl: string;
/** Every request the "other" (not testmarket) site received: method, path and how long it took to answer, in ms. */
const otherRequests: { method: string; url: string; ms: number }[] = [];
let closedUrl: string;
let dir: string;

beforeAll(async () => {
  tm = await createTestmarketServer({ controlToken: 'fixture-control-token-not-secret' });
  tm.store.createUser({ username: SELLER.username, password: SELLER.password });
  other = createServer((req, res) => {
    const started = Date.now();
    res.on('finish', () => otherRequests.push({ method: req.method ?? '', url: req.url ?? '', ms: Date.now() - started }));
    res.setHeader('content-type', 'text/html');
    res.end('<html><body><form><input name="username"><input name="password"><button data-testid="login-submit">Go</button></form></body></html>');
  });
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', () => resolve()));
  otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  // A local port that refuses connections: listen on a free port, then close it.
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', () => resolve()));
  closedUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-enroll-'));
});

afterAll(async () => {
  await tm?.close();
  if (other) await new Promise<void>((resolve) => other.close(() => resolve()));
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

type FixtureRun = { code: number; stdout: string; stderr: string; ms: number };

/** The failure message of every exit-code assertion: why the fixture ended, so an unexpected exit explains itself. */
function why(r: FixtureRun): string {
  const stderr = r.stderr.trim() || '(empty)';
  const stdout = r.stdout.slice(-2000).trim() || '(empty)';
  return `fixture exit ${r.code} after ${r.ms} ms\nstderr: ${stderr}\nstdout (tail): ${stdout}`;
}

/** Runs the fixture with the TEST password on stdin, the way ops/testing/enroll-test-account.sh does. */
function fixture(args: string[], password: string): Promise<FixtureRun> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [FIXTURE, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(password);
  });
}

describe('ops/testing/enroll-testmarket-fixture.mjs (TEST FIXTURE)', () => {
  it('signs the test user into the profile so a later browser on that profile is still signed in', async () => {
    const profile = path.join(dir, 'acc_fixture1');
    const r = await fixture(['--profile', profile, '--base-url', tm.url, '--username', SELLER.username], SELLER.password);
    expect(r.code, why(r)).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ enrolled: true, username: SELLER.username, profile });
    expect(r.stdout + r.stderr).not.toContain(SELLER.password);
    // The same check the worker's testmarket adapter makes before every job (checkSession).
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(`${tm.url}/listings/mine`, { waitUntil: 'domcontentloaded' });
      expect(new URL(page.url()).pathname).toBe('/listings/mine');
      expect((await page.locator('[data-testid=current-user]').first().textContent())?.trim()).toBe(SELLER.username);
    } finally {
      await context.close();
    }
  });

  it('reports a wrong password as a failed sign-in', async () => {
    const r = await fixture(['--profile', path.join(dir, 'acc_fixture2'), '--base-url', tm.url, '--username', SELLER.username], 'wrong-password');
    expect(r.code, why(r)).toBe(1);
    expect(r.stderr).toContain('testmarket refused the sign-in');
  });

  it('refuses a site that is not testmarket and types nothing there', async () => {
    otherRequests.length = 0;
    const r = await fixture(['--profile', path.join(dir, 'acc_fixture3'), '--base-url', otherUrl, '--username', SELLER.username], SELLER.password);
    expect(r.code, `${why(r)}\nthe other site answered: ${JSON.stringify(otherRequests)}`).toBe(3);
    expect(r.stderr).toContain('is not testmarket');
    expect(r.stderr).toContain('typed nothing');
    // Only page loads reached the other site: no form was submitted to it.
    expect(otherRequests.length).toBeGreaterThan(0);
    expect(otherRequests.every((q) => q.method === 'GET'), JSON.stringify(otherRequests)).toBe(true);
    expect(r.stdout + r.stderr).not.toContain(SELLER.password);
  });

  it('reports a site that cannot be loaded in one plain line, exits 1 and types nothing', async () => {
    const r = await fixture(['--profile', path.join(dir, 'acc_fixture7'), '--base-url', closedUrl, '--username', SELLER.username], SELLER.password);
    expect(r.code, why(r)).toBe(1);
    const lines = r.stderr.trim().split('\n');
    expect(lines, why(r)).toHaveLength(1);
    expect(lines[0]?.startsWith(`could not load ${closedUrl}/login: `), why(r)).toBe(true);
    expect(lines[0]?.endsWith('; typed nothing'), why(r)).toBe(true);
    expect(r.stdout).toBe('');
    expect(r.stdout + r.stderr).not.toContain(SELLER.password);
  });

  it('refuses real platforms before opening a browser, and needs every argument and a password', async () => {
    const real = await fixture(['--profile', path.join(dir, 'acc_fixture4'), '--base-url', 'https://www.facebook.com', '--username', 'x'], 'x');
    expect(real.code, why(real)).toBe(3);
    expect(real.stderr).toContain('only for testmarket');
    const missing = await fixture(['--profile', path.join(dir, 'acc_fixture5')], 'x');
    expect(missing.code, why(missing)).toBe(2);
    expect(missing.stderr).toContain('usage:');
    const empty = await fixture(['--profile', path.join(dir, 'acc_fixture6'), '--base-url', tm.url, '--username', SELLER.username], '');
    expect(empty.code, why(empty)).toBe(2);
    expect(empty.stderr).toContain('no TEST password on stdin');
  });
});
