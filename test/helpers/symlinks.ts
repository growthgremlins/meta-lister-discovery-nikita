import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Whether this machine lets the test process make a symbolic link (#348). Linux and macOS: yes. Windows: only with
 * Developer Mode on, or as an administrator. Without it, Node's symlinkSync fails with EPERM and Git Bash's `ln -s`
 * (under MSYS=winsymlinks:nativestrict) with "Operation not permitted". A test that needs a real link uses
 * `it.skipIf(!canSymlink)`; the reason is NO_SYMLINKS below.
 */
export const canSymlink: boolean = (() => {
  if (process.platform !== 'win32') return true;
  const dir = mkdtempSync(join(tmpdir(), 'mlp-symlink-probe-'));
  try {
    writeFileSync(join(dir, 'target'), '');
    symlinkSync(join(dir, 'target'), join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** Why a symlink test is skipped, for the skip note. */
export const NO_SYMLINKS = 'skipped: this Windows account cannot make symbolic links (turn on Developer Mode, or run as administrator)';
