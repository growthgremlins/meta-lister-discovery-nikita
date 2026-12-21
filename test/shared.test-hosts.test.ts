import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isApprovedTestHost, testmarketAddressProblem } from '../src/shared/test-hosts.js';

describe('testmarket web address rule', () => {
  it('accepts our own test app on this machine or a private network', () => {
    for (const address of [
      'http://127.0.0.1:4100',
      'http://192.168.1.20:4100',
      'https://127.0.0.1:18443',
      'http://10.0.0.5',
      'http://172.16.0.1',
      'http://172.31.255.255:8080',
      'http://localhost:4100',
      'http://[::1]:4100',
      'http://testmarket.lan',
      'http://box.internal:8080',
      'http://pc.home.arpa',
      'http://2130706433/', // the URL parser turns this into 127.0.0.1
    ]) {
      expect(testmarketAddressProblem(address), address).toBeNull();
    }
  });

  it('refuses every public site, Meta included, and anything that is not an http(s) address', () => {
    expect(testmarketAddressProblem('https://www.facebook.com/marketplace')).toMatch(/must be our own test app/);
    expect(testmarketAddressProblem('https://example.com')).toMatch(/must be our own test app/);
    for (const address of ['https://8.8.8.8', 'http://11.0.0.1', 'http://172.32.0.1', 'http://172.15.0.1', 'http://192.169.1.1', 'http://lan', 'http://evil.lan.example.com', 'http://192.168.1.20.nip.io']) {
      expect(testmarketAddressProblem(address), address).toMatch(/must be our own test app/);
    }
    expect(testmarketAddressProblem('ftp://127.0.0.1')).toBe('must start with http:// or https://');
    expect(testmarketAddressProblem('testmarket')).toBe('is not a web address');
  });

  it('looks only at the host name, ignoring case and a trailing dot', () => {
    expect(isApprovedTestHost('LOCALHOST')).toBe(true);
    expect(isApprovedTestHost('localhost.')).toBe(true);
    expect(isApprovedTestHost('www.facebook.com')).toBe(false);
  });

  it('names a live site in product code only where the Facebook sign-in keeps its one address (the src/ tripwire)', () => {
    // The owner approved Facebook sign-in and session check (task sgn-1, 2026-11-15), so one live address is needed in
    // product code. It lives in exactly one file, and that file names exactly one live host. Every other file under
    // src/ imports it from there. Listing, inbox and replies stay closed (O01/O02).
    const allowedFile = path.resolve('src/shared/protocol.ts');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
    const liveSite = /facebook\.com|fb\.com|messenger\.com|meta\.com/;
    const hits = files(path.resolve('src')).filter((file) => liveSite.test(readFileSync(file, 'utf8')));
    expect(hits.filter((file) => file !== allowedFile)).toEqual([]);
    const hosts = new Set(readFileSync(allowedFile, 'utf8').match(/[a-z0-9.-]*(?:facebook\.com|fb\.com|messenger\.com|meta\.com)/gi) ?? []);
    expect([...hosts]).toEqual(['www.facebook.com']);
  });
});
