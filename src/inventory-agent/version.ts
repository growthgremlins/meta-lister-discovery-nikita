import { readFileSync } from 'node:fs';
import path from 'node:path';

/*
 * The release this code came from, read the way the worker reads it for its heartbeat (readReleaseInfo in
 * src/worker/runner.ts): RELEASE.json at the release root (written by ops/release/make-release.ts), else package.json.
 * Kept separate so the agent does not load the worker's runner and everything behind it.
 */

function versionIn(file: string): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown };
    if (typeof version === 'string' && version) return version.slice(0, 64);
  } catch {
    // missing or unreadable: try the next source
  }
  return undefined;
}

export function readReleaseVersion(rootDir: string): string {
  return versionIn(path.join(rootDir, 'RELEASE.json')) ?? versionIn(path.join(rootDir, 'package.json')) ?? 'unknown';
}
