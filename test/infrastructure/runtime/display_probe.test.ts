import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { probeDisplay } from '../../../src/infrastructure/runtime/display_probe.js';
import type { DisplayProbeFs } from '../../../src/infrastructure/runtime/display_probe.js';

const noopFs: DisplayProbeFs = {
  statSync: () => {
    throw new Error('not found');
  },
};

describe('probeDisplay', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns UNKNOWN when no display variables are set', () => {
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    delete process.env.XAUTHORITY;
    const result = probeDisplay(process.env, noopFs);
    expect(result.isDisplayAvailable).toBe(false);
    expect(result.availability).toBe('UNAVAILABLE');
    expect(result.activeDisplayString).toBe('');
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('detects X display with socket', () => {
    process.env.DISPLAY = ':0';
    process.env.XAUTHORITY = '/tmp/xauth';

    const mockFs: DisplayProbeFs = {
      statSync: (p: string) => {
        if (p === '/tmp/.X11-unix/X0') {
          return { isSocket: () => true, isFile: () => false, mode: 0o600, uid: 1000 };
        }
        if (p === '/tmp/xauth') {
          return { isFile: () => true, isSocket: () => false, mode: 0o600, uid: 1000 };
        }
        throw new Error('not found');
      },
    };

    const result = probeDisplay(process.env, mockFs, () => 1000);
    expect(result.isDisplayAvailable).toBe(true);
    expect(result.availability).toBe('AVAILABLE');
    expect(result.isVirtualFramebufferActive).toBe(true);
  });

  it('treats Wayland display as UNKNOWN', () => {
    delete process.env.DISPLAY;
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    const result = probeDisplay(process.env, noopFs);
    expect(result.isDisplayAvailable).toBe(false);
    expect(result.availability).toBe('UNKNOWN');
    expect(result.activeDisplayString).toBe('wayland-0');
  });

  it('reports UNAVAILABLE when X socket is missing', () => {
    process.env.DISPLAY = ':1';
    process.env.XAUTHORITY = '/tmp/xauth';
    const mockFs: DisplayProbeFs = {
      statSync: (p: string) => {
        if (p === '/tmp/xauth') {
          return { isFile: () => true, isSocket: () => false, mode: 0o600, uid: 1000 };
        }
        throw new Error('not found');
      },
    };
    const result = probeDisplay(process.env, mockFs, () => 1000);
    expect(result.isDisplayAvailable).toBe(false);
    expect(result.availability).toBe('UNAVAILABLE');
  });

  describe('XAUTHORITY ownership and mode (ACK-1)', () => {
    const fsWith = (mode: number, uid: number): DisplayProbeFs => ({
      statSync: (p: string) => {
        if (p === '/tmp/.X11-unix/X0') return { isSocket: () => true, isFile: () => false, mode: 0o600, uid };
        if (p === '/tmp/xauth') return { isFile: () => true, isSocket: () => false, mode, uid };
        throw new Error('not found');
      },
    });
    const run = (mode: number, uid: number) => {
      process.env.DISPLAY = ':0';
      process.env.XAUTHORITY = '/tmp/xauth';
      return probeDisplay(process.env, fsWith(mode, uid), () => 1000).hasValidXAuthority;
    };
    it('accepts 0600 owned by us', () => expect(run(0o600, 1000)).toBe(true));
    it('rejects 0640', () => expect(run(0o640, 1000)).toBe(false));
    it('rejects 0644', () => expect(run(0o644, 1000)).toBe(false));
    it('rejects a foreign uid', () => expect(run(0o600, 0)).toBe(false));
  });
});
