import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { assertHeadedBrowser } from './helpers/headed-worker.js';
import { canSymlink, NO_SYMLINKS } from './helpers/symlinks.js';

/**
 * R3 on the G10 (W2e 2026-11-16): the retitled browser main has one joined cmdline field and a zeroed environ
 * (R1 EVIDENCE environ=empty on the same host). The headed-browser check must prove the display through the lease's
 * X socket, keep environ as a supplementary check only, and still fail closed. A fake /proc and `ss -xpnH` text.
 * The fake /proc/<pid>/exe is a symbolic link, made while the suite is collected, so where links cannot be made the
 * suite is not registered at all (vitest collects a skipped describe's body too) and one skipped test says why (#348).
 */
if (!canSymlink) it.skip(`assertHeadedBrowser (R3): ${NO_SYMLINKS}`, () => {});
else describe('assertHeadedBrowser (R3: retitled main, zeroed environ)', () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const MAIN = 500;
  const RENDERER = 501;
  const XVFB = 100;
  const PROFILE = '/p/acc_a';
  const pinned = join(root, 'bin', 'chromium-1248', 'chrome-linux64', 'chrome');
  mkdirSync(join(root, 'bin', 'chromium-1248', 'chrome-linux64'), { recursive: true });
  writeFileSync(pinned, '');
  const proc = (pid: number, cmdline: string, environ: string) => {
    const dir = join(root, String(pid));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cmdline'), cmdline);
    writeFileSync(join(dir, 'environ'), environ);
    rmSync(join(dir, 'exe'), { force: true });
    symlinkSync(pinned, join(dir, 'exe'));
  };
  const sockRow = (local: string, linode: number, pinode: number, pid: number) =>
    `u_str ESTAB 0 0 ${local} ${linode} * ${pinode} users:(("x",pid=${pid},fd=3))`;
  const clientRow = (peer: string, linode: number, pinode: number, pid: number) =>
    `u_str ESTAB 0 0 * ${linode} ${peer} ${pinode} users:(("chrome",pid=${pid},fd=9))`;
  const good = [sockRow('/tmp/.X11-unix/X8', 10, 20, XVFB), clientRow('/tmp/.X11-unix/X8', 20, 10, MAIN)].join('\n');
  const headedMain = `${pinned} --user-data-dir=${PROFILE} --no-first-run\0`;
  proc(RENDERER, `${pinned} --type=renderer --user-data-dir=${PROFILE}\0`, '\0\0');
  const run = (ssText: () => string) =>
    assertHeadedBrowser(PROFILE, { display: ':8', serverPid: XVFB }, { procRoot: root, ssText, pollMs: 0 });

  it('passes on the G10 shape: one joined cmdline field, zeroed environ, the lease X socket', async () => {
    proc(MAIN, headedMain, '\0\0\0\0');
    await expect(run(() => good)).resolves.toEqual({
      pid: MAIN,
      display: { x11_mine: 1, server_owned: true, x11_other: 0, environ: 'empty' },
    });
  });
  it('fails closed: the browser is a client of another X server only', async () => {
    proc(MAIN, headedMain, '\0\0');
    const other = [sockRow('/tmp/.X11-unix/X8', 10, 20, XVFB), sockRow('/tmp/.X11-unix/X5', 30, 40, 999), clientRow('/tmp/.X11-unix/X5', 40, 30, MAIN)].join('\n');
    await expect(run(() => other)).rejects.toThrow(/3a/);
  });
  it('fails closed: a readable environ names another DISPLAY', async () => {
    proc(MAIN, headedMain, 'HOME=/h\0DISPLAY=:9\0');
    await expect(run(() => good)).rejects.toThrow(/3d/);
  });
  it('fails closed: --headless inside the joined cmdline field', async () => {
    proc(MAIN, `${pinned} --headless=new --user-data-dir=${PROFILE}\0`, '\0\0');
    await expect(run(() => good)).rejects.toThrow(/2: no --headless/);
  });
  it('fails closed: no browser main for the profile, and a sibling profile sharing its prefix is not it', async () => {
    rmSync(join(root, String(MAIN)), { recursive: true, force: true });
    // /p/acc_ab starts with /p/acc_a: a prefix match would pick this browser and report the wrong failure.
    proc(502, `${pinned} --user-data-dir=${PROFILE}b --no-first-run\0`, '\0\0');
    await expect(run(() => good)).rejects.toThrow(/no headed browser process/);
  });
});
