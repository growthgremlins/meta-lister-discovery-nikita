// The GitHub CLI runner the engine and the CLI share, shaped like scripts/dev/devflow-lib.mjs expects:
// gh(args, { input, timeout }) -> { code, out, err } (trimmed). cfg.ghBin is [bin, ...leading args] (a test's fake gh).
import { spawnSync } from 'node:child_process';

export function makeGh(cfg) {
  return (args, { input, timeout = 120_000 } = {}) => {
    const [bin, ...pre] = cfg.ghBin;
    // maxBuffer: the queue's issue list carries up to 500 bodies, past spawnSync's 1 MiB default (as lib/git.mjs)
    const r = spawnSync(bin, [...pre, ...args], { cwd: cfg.repoRoot, encoding: 'utf8', windowsHide: true, timeout,
      maxBuffer: 64 * 1024 * 1024, ...(input != null ? { input } : {}) });
    return { code: r.status ?? -1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || String(r.error?.message ?? '') };
  };
}
