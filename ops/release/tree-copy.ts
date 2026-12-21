import { chmodSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Copy an extension tree to `to` (which must not exist) with explicit modes: directories 0755, files 0644, regular
 * files only, bytes unchanged. A git checkout takes its modes from the umask; the G10 test user's 0002 gives 0775/0664
 * (W2d, W2h), and the worker's extension tree check (src/worker/extension/spec.ts) rightly refuses any group- or
 * other-writable entry. Modes are not hashed and the id comes from the manifest key, so the copy keeps the source's
 * tree hash and id. CI's e2e step reproduces that checkout (umask 0002, fixtures g+w; see ci.yml).
 */
export function copyTreeWithModes(from: string, to: string): void {
  mkdirSync(to);
  chmodSync(to, 0o755);
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) copyTreeWithModes(src, dst);
    else if (e.isFile()) {
      copyFileSync(src, dst);
      chmodSync(dst, 0o644);
    } else throw new Error(`unexpected entry in the extension tree: ${src}`);
  }
}
