import { describe, expect, it } from 'vitest';
import { cmdlineTokens } from './helpers/headed.js';

describe('launchProof cmdline tokens (item 2 must see a retitled cmdline)', () => {
  it('splits NUL-separated fields', () => {
    expect(cmdlineTokens('/c/chrome\0--no-first-run\0')).toEqual(['/c/chrome', '--no-first-run']);
  });
  it('splits a retitled single space-joined field with a trailing NUL, so --headless is not hidden', () => {
    const t = cmdlineTokens('/c/chrome --headless=new --user-data-dir=/p/x --no-first-run\0');
    expect(t.filter((a) => a.startsWith('--headless'))).toEqual(['--headless=new']);
  });
  it('splits a partial retitle with tail fields', () => {
    const t = cmdlineTokens('/c/chrome --user-data-dir=/p/x --head\0less=new\0--remote-debugging-port=0\0');
    expect(t).toContain('--remote-debugging-port=0');
  });
  it('a headed retitled cmdline has no --headless token', () => {
    const t = cmdlineTokens('/c/chrome --user-data-dir=/p/x --no-first-run\0');
    expect(t.filter((a) => a.startsWith('--headless'))).toEqual([]);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { assertDisplayIdentity, assertNotHeadless } from './helpers/headed.js';

describe('launchProof item 3: display identity from ss -xpnH (retitled main, zeroed environ)', () => {
  const root = mkdtempSync(join(tmpdir(), 'lp-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const BROWSER = 500;
  const XVFB = 100;
  const sockRow = (local: string, linode: number, pinode: number, pid: number) =>
    `u_str ESTAB 0 0 ${local} ${linode} * ${pinode} users:(("x",pid=${pid},fd=3))`;
  const clientRow = (peer: string, linode: number, pinode: number, pid: number) =>
    `u_str ESTAB 0 0 * ${linode} ${peer} ${pinode} users:(("chrome",pid=${pid},fd=9))`;
  const good = [sockRow('/tmp/.X11-unix/X77', 10, 20, XVFB), clientRow('/tmp/.X11-unix/X77', 20, 10, BROWSER)].join('\n');
  const mk = (environ: string) => {
    const dir = join(root, String(BROWSER));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'environ'), environ);
    writeFileSync(join(dir, 'cmdline'), '/c/chrome --user-data-dir=/p/x --no-first-run\0');
  };
  const run = (ssText: () => string) =>
    assertDisplayIdentity({ pid: BROWSER, display: ':77', serverPid: XVFB, ssText, procRoot: root, pollMs: 0 });
  it('passes: zeroed environ and ss shows the lease connections', async () => {
    mk('\0\0\0\0');
    await expect(run(() => good)).resolves.toEqual({ x11_mine: 1, server_owned: true, x11_other: 0, environ: 'empty' });
  });
  it('passes: environ with the lease DISPLAY is reported as display_match', async () => {
    mk('HOME=/h\0DISPLAY=:77\0');
    await expect(run(() => good)).resolves.toEqual({ x11_mine: 1, server_owned: true, x11_other: 0, environ: 'display_match' });
  });
  it('passes: environ without DISPLAY is reported as no_display', async () => {
    mk('HOME=/h\0');
    await expect(run(() => good)).resolves.toMatchObject({ environ: 'no_display' });
  });
  it('fails 3: no connections', async () => {
    mk('\0\0');
    await expect(run(() => sockRow('/tmp/.X11-unix/X77', 10, 20, XVFB))).rejects.toThrow(/3/);
  });
  it('fails 3: connection to another X server', async () => {
    mk('\0\0');
    const t = [sockRow('/tmp/.X11-unix/X77', 10, 20, XVFB), sockRow('/tmp/.X11-unix/X5', 30, 40, 999), clientRow('/tmp/.X11-unix/X5', 40, 30, BROWSER)].join('\n');
    await expect(run(() => t)).rejects.toThrow(/3/);
  });
  it('fails 3: server row owned by a different pid', async () => {
    mk('\0\0');
    const t = [sockRow('/tmp/.X11-unix/X77', 10, 20, 4242), clientRow('/tmp/.X11-unix/X77', 20, 10, BROWSER)].join('\n');
    await expect(run(() => t)).rejects.toThrow(/3/);
  });
  it('fails 3: environ non-zero with DISPLAY=:9', async () => {
    mk('DISPLAY=:9\0');
    await expect(run(() => good)).rejects.toThrow(/3/);
  });
  it('fails 3: ss throws', async () => {
    mk('\0\0');
    await expect(
      run(() => {
        throw new Error('ss missing');
      }),
    ).rejects.toThrow(/3/);
  });
  it('fails 2: retitled argv containing --headless=new', async () => {
    mk('\0\0');
    writeFileSync(join(root, String(BROWSER), 'cmdline'), '/c/chrome --headless=new --user-data-dir=/p/x\0');
    expect(() => assertNotHeadless(readFileSync(join(root, String(BROWSER), 'cmdline'), 'utf8'))).toThrow(/2/);
  });
});
