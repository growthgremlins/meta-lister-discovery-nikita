import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const TASK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dev', 'task.mjs');
let unlinkLinks: (root: string, maxDepth?: number) => string[];
beforeAll(async () => { ({ unlinkLinks } = (await import(pathToFileURL(TASK).href)) as { unlinkLinks: typeof unlinkLinks }); });

/**
 * task.mjs cleanup unlinks symlinks and junctions before git worktree remove, so a node_modules linked from another
 * worktree is never followed and emptied (incident 2026-12-05, docs/dev/LESSONS.md). Scratch folders are named
 * meta-lister-* so test/setup/temp-cleanup.ts removes them.
 */
describe('unlinkLinks', () => {
  it('removes a linked node_modules and nested links without touching their targets', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'meta-lister-links-'));
    const shared = path.join(root, 'shared-node_modules');
    mkdirSync(path.join(shared, 'pkg'), { recursive: true });
    writeFileSync(path.join(shared, 'pkg', 'index.js'), 'module.exports = 1;\n');
    const wt = path.join(root, 'worktree');
    mkdirSync(path.join(wt, 'sub'), { recursive: true });
    mkdirSync(path.join(wt, '.git'));
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(shared, path.join(wt, 'node_modules'), type);
    symlinkSync(shared, path.join(wt, 'sub', 'linked'), type);

    const removed = unlinkLinks(wt);

    expect(removed.map((p) => path.relative(wt, p)).sort()).toEqual(['node_modules', path.join('sub', 'linked')].sort());
    expect(existsSync(path.join(wt, 'node_modules'))).toBe(false);
    expect(existsSync(path.join(shared, 'pkg', 'index.js'))).toBe(true);
  });

  it('does not search inside a real node_modules folder', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'meta-lister-links-'));
    const wt = path.join(root, 'worktree');
    mkdirSync(path.join(wt, 'node_modules', '.bin'), { recursive: true });
    const target = path.join(root, 'target');
    mkdirSync(target);
    symlinkSync(target, path.join(wt, 'node_modules', '.bin', 'x'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(unlinkLinks(wt)).toEqual([]);
  });
});
