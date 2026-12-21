import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { verifyAndPreflight } from '../../../src/infrastructure/runtime/validation_harness.js';
import type { ValidationFs } from '../../../src/infrastructure/runtime/validation_harness.js';
import type { IRuntimeReadinessInterceptor } from '../../../src/infrastructure/runtime/types.js';
import { probeDisplay } from '../../../src/infrastructure/runtime/display_probe.js';
import { collectProcessMetrics } from '../../../src/infrastructure/runtime/health_monitor.js';

vi.mock('../../../src/infrastructure/runtime/display_probe.js', () => ({
  probeDisplay: vi.fn(),
}));

vi.mock('../../../src/infrastructure/runtime/health_monitor.js', () => ({
  collectProcessMetrics: vi.fn(),
}));

const tmpRoots: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreidas-preflight-'));
  tmpRoots.push(dir);
  return dir;
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function realFs(): ValidationFs {
  return {
    statSync: (p) => fs.statSync(p),
    lstatSync: (p) => fs.lstatSync(p),
    existsSync: (p) => fs.existsSync(p),
    accessSync: (p, mode) => fs.accessSync(p, mode),
  };
}

function mockDisplay(available: boolean): void {
  vi.mocked(probeDisplay).mockReturnValue({
    isDisplayAvailable: available,
    availability: available ? 'AVAILABLE' : 'UNAVAILABLE',
    activeDisplayString: available ? ':0' : '',
    hasValidXAuthority: available,
    isVirtualFramebufferActive: available,
    errors: available ? [] : ['no display available'],
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(collectProcessMetrics).mockResolvedValue([]);
});

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('verifyAndPreflight — executable access', () => {
  it('T01: accepts an accessible executable file and checks X_OK', async () => {
    mockDisplay(true);
    const profile = makeTmpDir();
    const binary = process.execPath;
    const base = realFs();
    const accessCalls: Array<{ path: string; mode: number | undefined }> = [];
    const fsDouble: ValidationFs = {
      ...base,
      accessSync: (p, mode) => {
        accessCalls.push({ path: path.resolve(p), mode });
        base.accessSync(p, mode);
      },
    };

    const report = await verifyAndPreflight(
      profile,
      binary,
      {},
      { fsImpl: fsDouble, platform: 'linux' },
    );

    expect(report.browserCapabilities).toHaveLength(1);
    expect(report.browserCapabilities[0].isExecutableValid).toBe(true);
    const binaryCall = accessCalls.find((c) => c.path === path.resolve(binary));
    expect(binaryCall).toBeDefined();
    expect(binaryCall?.mode).toBe(fs.constants.X_OK);
  });

  it.skipIf(process.platform !== 'linux')(
    'T01b: accepts a real temporary executable on Linux',
    async () => {
      mockDisplay(true);
      const profile = makeTmpDir();
      const binary = path.join(makeTmpDir(), 'fake-browser');
      fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(binary, 0o755);

      const report = await verifyAndPreflight(
        profile,
        binary,
        {},
        { fsImpl: realFs(), platform: 'linux' },
      );

      expect(report.browserCapabilities[0].isExecutableValid).toBe(true);
    },
  );

  it('T02: rejects a directory as the executable', async () => {
    mockDisplay(true);
    const profile = makeTmpDir();
    const binaryDir = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      binaryDir,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.browserCapabilities[0].isExecutableValid).toBe(false);
  });

  it('T03: rejects an executable whose access check throws EACCES', async () => {
    mockDisplay(true);
    const profile = makeTmpDir();
    const binary = process.execPath;
    const base = realFs();
    const deniedFs: ValidationFs = {
      ...base,
      accessSync: (p, mode) => {
        if (path.resolve(p) === path.resolve(binary)) throw errno('EACCES');
        base.accessSync(p, mode);
      },
    };

    const report = await verifyAndPreflight(
      profile,
      binary,
      {},
      { fsImpl: deniedFs, platform: 'linux' },
    );

    expect(report.browserCapabilities[0].isExecutableValid).toBe(false);
  });
});

describe('verifyAndPreflight — profile access', () => {
  it('T04: accepts an existing writable profile directory', async () => {
    mockDisplay(true);
    const profile = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.browserCapabilities[0].hasWritePermission).toBe(true);
  });

  it('T05: rejects a regular file used as the profile path', async () => {
    mockDisplay(true);
    const root = makeTmpDir();
    const profileFile = path.join(root, 'profile.txt');
    fs.writeFileSync(profileFile, 'not a directory');

    const report = await verifyAndPreflight(
      profileFile,
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.browserCapabilities[0].hasWritePermission).toBe(false);
  });

  it('T06: accepts a nonexistent nested profile under a writable ancestor without creating it', async () => {
    mockDisplay(true);
    const root = makeTmpDir();
    const profile = path.join(root, 'nested', 'deeper');

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.browserCapabilities[0].hasWritePermission).toBe(true);
    expect(fs.existsSync(profile)).toBe(false);
  });

  it('T07: rejects a profile whose existing ancestor denies access', async () => {
    mockDisplay(true);
    const ancestor = makeTmpDir();
    const profile = path.join(ancestor, 'nested', 'deeper');
    const base = realFs();
    const deniedFs: ValidationFs = {
      ...base,
      accessSync: (p, mode) => {
        if (path.resolve(p) === path.resolve(ancestor)) throw errno('EACCES');
        base.accessSync(p, mode);
      },
    };

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      {},
      { fsImpl: deniedFs, platform: 'linux' },
    );

    expect(report.browserCapabilities[0].hasWritePermission).toBe(false);
  });

  it('T08: rejects empty and whitespace-only profile paths', async () => {
    mockDisplay(true);

    const empty = await verifyAndPreflight(
      '',
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );
    expect(empty.browserCapabilities[0].hasWritePermission).toBe(false);

    const blank = await verifyAndPreflight(
      '   ',
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );
    expect(blank.browserCapabilities[0].hasWritePermission).toBe(false);
  });

  it('T09: rejects a dangling profile-directory symlink', async () => {
    mockDisplay(true);
    const root = makeTmpDir();
    const dangling = path.join(root, 'dangling');
    const base = realFs();
    const symlinkFs: ValidationFs = {
      ...base,
      lstatSync: (p) => {
        if (path.resolve(p) === path.resolve(dangling)) {
          return { isFile: () => false, isDirectory: () => false, mode: 0o777 };
        }
        return base.lstatSync(p);
      },
      statSync: (p) => {
        if (path.resolve(p) === path.resolve(dangling)) throw errno('ENOENT');
        return base.statSync(p);
      },
    };

    const report = await verifyAndPreflight(
      dangling,
      process.execPath,
      {},
      { fsImpl: symlinkFs, platform: 'linux' },
    );

    expect(report.browserCapabilities[0].hasWritePermission).toBe(false);
  });
});

describe('verifyAndPreflight — readiness', () => {
  it('T10: headless with no X11 display keeps display unavailable but can be ready', async () => {
    mockDisplay(false);
    const profile = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      { isHeadless: true },
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.display.isDisplayAvailable).toBe(false);
    expect(report.display.hasValidXAuthority).toBe(false);
    expect(report.isReadyForAutomation).toBe(true);
  });

  it('T11: headed with no X11 display is not ready', async () => {
    mockDisplay(false);
    const profile = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.isReadyForAutomation).toBe(false);
  });

  it('T12: empty process metrics do not block readiness', async () => {
    mockDisplay(true);
    vi.mocked(collectProcessMetrics).mockResolvedValue([]);
    const profile = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.activeProcessHealth).toHaveLength(0);
    expect(report.isReadyForAutomation).toBe(true);
  });

  it('T12b: a dead diagnostic process metric does not block headless readiness', async () => {
    mockDisplay(false);
    vi.mocked(collectProcessMetrics).mockResolvedValue([
      {
        pid: process.pid,
        cpuUsagePercentage: 0,
        memoryResidentSetSizeBytes: 0,
        activeThreadsCount: 0,
        isProcessAlive: false,
        elapsedRuntimeSeconds: 0,
      },
    ]);
    const profile = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      { isHeadless: true },
      { fsImpl: realFs(), platform: 'linux' },
    );

    expect(report.activeProcessHealth).toHaveLength(1);
    expect(report.activeProcessHealth[0].isProcessAlive).toBe(false);
    expect(report.isReadyForAutomation).toBe(true);
  });

  it('T13: unsupported Windows host is never ready', async () => {
    mockDisplay(true);
    const profile = makeTmpDir();

    const report = await verifyAndPreflight(
      profile,
      process.execPath,
      {},
      { fsImpl: realFs(), platform: 'win32' },
    );

    expect(report.environment).toBe('UNSUPPORTED_HOST');
    expect(report.activeProcessHealth).toHaveLength(0);
    expect(report.isReadyForAutomation).toBe(false);
  });

  it('T14: implementation is callable through IRuntimeReadinessInterceptor', async () => {
    mockDisplay(false);
    const profile = makeTmpDir();
    const interceptor: IRuntimeReadinessInterceptor = { verifyAndPreflight };

    const report = await interceptor.verifyAndPreflight(profile, process.execPath, {
      isHeadless: true,
    });

    expect(report.display.isDisplayAvailable).toBe(false);
    expect(report.browserCapabilities).toHaveLength(1);
  });
});
