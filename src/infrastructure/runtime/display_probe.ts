import { DisplayStatus, DisplayAvailability } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DisplayProbeFs {
  statSync(path: string): { isFile(): boolean; isSocket(): boolean; mode: number; uid?: number };
}

export function probeDisplay(
  env: NodeJS.ProcessEnv = process.env,
  fsImpl: DisplayProbeFs = fs,
  getuid?: () => number,
): DisplayStatus {
  const errors: string[] = [];
  const display = env.DISPLAY?.trim() ?? '';
  const waylandDisplay = env.WAYLAND_DISPLAY?.trim() ?? '';
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim() ?? '';
  const xauthority = env.XAUTHORITY?.trim() ?? '';

  const activeDisplayString = display || waylandDisplay || '';

  let hasValidXAuthority = false;
  if (xauthority) {
    try {
      const stat = fsImpl.statSync(xauthority);
      // ACK-1: a usable Xauthority is a regular file with no group/other bits, owned by us. Mode bits and uid mean nothing on
      // win32, so there (with no injected getuid) the legacy check stays as it was.
      const uidFn = getuid ?? (typeof process.getuid === 'function' ? () => process.getuid!() : undefined);
      if (process.platform === 'win32' && !getuid) {
        hasValidXAuthority = stat.isFile() && (stat.mode & 0o600) !== 0;
      } else {
        hasValidXAuthority =
          stat.isFile() && (stat.mode & 0o077) === 0 && (!uidFn || stat.uid === uidFn());
      }
    } catch {
      errors.push(`XAUTHORITY path ${xauthority} is not accessible`);
    }
  } else {
    errors.push('XAUTHORITY environment variable is not set');
  }

  let isVirtualFramebufferActive = false;
  if (display) {
    const displayNumber = display.replace(/^:/, '');
    const socketPath = path.posix.join('/tmp', '.X11-unix', `X${displayNumber}`);
    try {
      const stat = fsImpl.statSync(socketPath);
      isVirtualFramebufferActive = stat.isSocket();
    } catch {
      errors.push(`Display socket ${socketPath} is not present or not a socket`);
    }
  }

  let availability: DisplayAvailability;
  if (display && isVirtualFramebufferActive) {
    availability = 'AVAILABLE';
  } else if (display && !isVirtualFramebufferActive) {
    availability = 'UNAVAILABLE';
  } else if (waylandDisplay) {
    availability = 'UNKNOWN';
  } else {
    availability = 'UNAVAILABLE';
  }

  const isDisplayAvailable = availability === 'AVAILABLE';

  return {
    isDisplayAvailable,
    availability,
    activeDisplayString,
    hasValidXAuthority,
    isVirtualFramebufferActive,
    errors,
  };
}
