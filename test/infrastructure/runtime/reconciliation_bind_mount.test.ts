import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { requirePrivilegedOrSkip } from '../../helpers/lock-root.js';

/**
 * G10 V3 R11, with real Chromium: in a private mount namespace the profile P is bind-mounted at B and the browser is
 * launched on B. Reconciling P must never say CLEAR while that browser runs (V3 said CLEAR 30/30), and must say CLEAR
 * once it has exited. Needs sudo (mount) and a Playwright Chromium.
 */
const privileged = process.platform === 'linux' && requirePrivilegedOrSkip();
const hasChromium = privileged && existsSync(chromium.executablePath());

describe.runIf(hasChromium)('bind-mount alias of an active profile (real Chromium, sudo)', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dreidas-bind-'));
    mkdirSync(join(dir, 'profile'));
    mkdirSync(join(dir, 'alias'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reports LOCKED, never CLEAR, while Chromium uses the profile through a bind mount', () => {
    const profile = join(dir, 'profile');
    const alias = join(dir, 'alias');
    const probe = resolve('test/infrastructure/runtime/fixtures/bind-mount-probe.mjs');
    const uid = String(process.getuid!());
    const gid = String(process.getgid!());
    // The real HOME: without PLAYWRIGHT_BROWSERS_PATH (GitHub's runners) Playwright finds Chromium under ~/.cache.
    const env = [`PATH=${process.env['PATH'] ?? '/usr/bin:/bin'}`, `HOME=${process.env['HOME'] ?? dir}`];
    if (process.env['PLAYWRIGHT_BROWSERS_PATH']) env.push(`PLAYWRIGHT_BROWSERS_PATH=${process.env['PLAYWRIGHT_BROWSERS_PATH']}`);
    const run = spawnSync(
      'sudo',
      ['-n', 'unshare', '--mount', '--propagation', 'private', '--', 'sh', '-c',
        'mount --bind "$1" "$2" && shift 2 && exec setpriv --reuid="$1" --regid="$2" --init-groups -- env -i "$3" "$4" ${5:+"$5"} "$6" --import tsx "$7" "$8" "$9" 12',
        'probe', profile, alias, uid, gid, env[0]!, env[1]!, env[2] ?? '', process.execPath, probe, profile, alias],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL' },
    );
    expect(run.signal, run.stderr).toBeNull();
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout.trim().split('\n').pop()!) as { results: string[]; filesUnderAlias: number; afterClose: string };
    expect(out.filesUnderAlias, 'the browser must really hold files under the alias').toBeGreaterThan(0);
    expect(out.results).toHaveLength(12);
    expect(out.results.filter((r) => r === 'CLEAR')).toEqual([]);
    expect(new Set(out.results)).toEqual(new Set(['LOCKED']));
    expect(out.afterClose).toBe('CLEAR');
  }, 120_000);
});
