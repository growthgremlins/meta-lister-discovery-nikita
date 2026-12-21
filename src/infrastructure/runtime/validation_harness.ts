import {
  BrowserCapabilityReport,
  DisplayStatus,
  IRuntimeReadinessInterceptor,
  PreflightOptions,
  ResourceMetrics,
  RuntimeReadinessReport,
} from './types.js';
import { probeDisplay } from './display_probe.js';
import { collectProcessMetrics } from './health_monitor.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ValidationFs {
  statSync(path: string): { isFile(): boolean; isDirectory(): boolean; mode: number };
  lstatSync(path: string): { isFile(): boolean; isDirectory(): boolean; mode: number };
  existsSync(path: string): boolean;
  accessSync(path: string, mode?: number): void;
}

export interface PreflightDependencies {
  fsImpl?: ValidationFs;
  platform?: NodeJS.Platform;
}

export async function verifyAndPreflight(
  profilePath: string,
  preferredBinaryPath: string,
  options: PreflightOptions = {},
  dependencies: PreflightDependencies = {},
): Promise<RuntimeReadinessReport> {
  const fsImpl = dependencies.fsImpl ?? fs;
  const platform = dependencies.platform ?? process.platform;

  const display = probeDisplay();
  const browserCapabilities = await inspectBrowserCapability(
    preferredBinaryPath,
    profilePath,
    false,
    fsImpl,
  );
  const currentPid = process.pid;
  const activeProcessHealth =
    platform === 'linux'
      ? await collectProcessMetrics([currentPid], { observationIntervalMs: 100 })
      : [];

  const hardwareDiagnostics = {
    allocatedCores: os.cpus().length,
    totalSystemMemoryBytes: os.totalmem(),
    hardwareModelSummary: `${os.type()} ${os.release()} ${os.arch()}`,
  };

  const isDisplayReady =
    options.isHeadless === true || display.isDisplayAvailable === true;

  const isBrowserReady =
    browserCapabilities.length > 0 &&
    browserCapabilities.every(
      (b) => b.isExecutableValid && b.hasWritePermission && !b.isLocked,
    );

  const isReadyForAutomation =
    platform === 'linux' && isDisplayReady && isBrowserReady;

  return {
    timestamp: new Date().toISOString(),
    environment: platform === 'linux' ? 'LINUX_KVM_VM' : 'UNSUPPORTED_HOST',
    display,
    browserCapabilities,
    activeProcessHealth,
    isReadyForAutomation,
    hardwareDiagnostics,
  };
}

const implementation:
  IRuntimeReadinessInterceptor['verifyAndPreflight'] =
    verifyAndPreflight;
void implementation;

async function inspectBrowserCapability(
  binaryPath: string,
  profilePath: string,
  runVersionCommand = false,
  fsImpl: ValidationFs = fs,
): Promise<BrowserCapabilityReport[]> {
  const report: BrowserCapabilityReport = {
    binaryPath,
    isExecutableValid: false,
    versionString: null,
    profilePath,
    hasWritePermission: false,
    isLocked: false,
  };

  if (binaryPath.trim()) {
    try {
      const stat = fsImpl.statSync(binaryPath);
      if (stat.isFile()) {
        fsImpl.accessSync(binaryPath, fs.constants.X_OK);
        report.isExecutableValid = true;
      }
    } catch {
      // leave false
    }
  }

  report.hasWritePermission = canWriteProfilePath(profilePath, fsImpl);

  // profile lock detection (non‑mutating)
  if (profilePath.trim()) {
    const lockCandidates = ['lock', 'SingletonLock', 'SingletonCookie'];
    for (const candidate of lockCandidates) {
      const lockPath = path.join(profilePath, candidate);
      if (fsImpl.existsSync(lockPath)) {
        report.isLocked = true;
        break;
      }
    }
  }

  if (runVersionCommand && report.isExecutableValid) {
    try {
      const { stdout } = await execFileAsync(binaryPath, ['--version'], { timeout: 2000 });
      report.versionString = stdout.trim().split('\n')[0] ?? null;
    } catch {
      // leave null
    }
  }

  return [report];
}

function canWriteProfilePath(
  profilePath: string,
  fsImpl: ValidationFs,
): boolean {
  if (!profilePath.trim()) return false;

  let current = path.resolve(profilePath);

  for (;;) {
    try {
      // Inspect the entry itself without following symlinks.
      fsImpl.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      // Only an actually missing path permits ancestor search.
      if (code !== 'ENOENT') return false;

      const parent = path.dirname(current);
      if (parent === current) return false;

      current = parent;
      continue;
    }

    try {
      // statSync follows directory symlinks.
      // A dangling symlink must fail, not be treated as missing.
      if (!fsImpl.statSync(current).isDirectory()) {
        return false;
      }

      fsImpl.accessSync(current, fs.constants.W_OK | fs.constants.X_OK);

      return true;
    } catch {
      return false;
    }
  }
}
