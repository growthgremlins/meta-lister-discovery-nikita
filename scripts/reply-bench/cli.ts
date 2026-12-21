// Shared by the two bench scripts (ai-reply-bench.ts, ai-reply-bench-buyers.ts): the command line and the key file rule.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** --name value pairs (a name may repeat) and bare switches. Anything else is a usage error. */
export function parseArgs(argv: readonly string[], switches: ReadonlySet<string>, usage: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]!;
    if (!k.startsWith('--')) throw new Error(usage);
    const name = k.slice(2);
    if (switches.has(name)) {
      out.set(name, ['']);
      continue;
    }
    const v = argv[(i += 1)];
    if (v === undefined) throw new Error(usage);
    out.set(name, [...(out.get(name) ?? []), v]);
  }
  return out;
}

/**
 * Why a key file may not be used, or null. A model key never sits inside a git checkout, this one or any other (a task
 * worktree's parent folders included), where a commit could pick it up. Links in the path are followed first.
 */
export function keyFileProblem(keyFile: string): string | null {
  const folder = path.dirname(path.resolve(keyFile));
  let real: string;
  try {
    real = realpathSync(folder);
  } catch {
    return `The key file's folder does not exist: ${folder}`;
  }
  for (let dir = real; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return `The key file must be outside every git checkout. It is inside ${dir}.`;
    if (path.dirname(dir) === dir) return null;
  }
}
