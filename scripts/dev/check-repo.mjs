#!/usr/bin/env node
// Repository consistency checks (CONTRIBUTING.md). Exit 1 when any check fails.
//   node scripts/dev/check-repo.mjs [--root <dir>]
// 1. Decision IDs in docs/decisions/ are unique (DNNN-slug.md; skipped when the folder is missing).
// 2. Migration numbers are unique in every migrations folder.
// 3. Every relative path named in CLAUDE.md, AGENTS.md and docs/README.md exists (missing documents are skipped).
// 4. No developer absolute paths (a user or home folder) in CLAUDE.md, AGENTS.md, .claude/** (not the supervisor),
//    scripts/dev/** and docs/dev/**.
// Files come from git ls-files (tracked files only); outside a git checkout, from the folder tree without the build output (dist/).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as L from './devflow-lib.mjs';

export function listFiles(root) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && r.stdout) return r.stdout.split('\0').filter(Boolean).filter((p) => existsSync(join(root, p)));
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (['.git', 'node_modules', '.worktrees', 'dist'].includes(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p); else out.push(relative(root, p).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return out;
}

// Every check: { name, ok, skipped?, problems: [] }.
export function runChecks(root, files = listFiles(root)) {
  const read = (p) => { try { return readFileSync(join(root, p), 'utf8'); } catch { return null; } };
  const results = [];

  const decisions = files.filter((p) => p.startsWith('docs/decisions/'));
  if (!decisions.length && !existsSync(join(root, 'docs', 'decisions'))) results.push({ name: 'decision IDs', ok: true, skipped: 'docs/decisions/ not present', problems: [] });
  else {
    const dups = L.duplicateDecisionIds(decisions);
    results.push({ name: 'decision IDs', ok: !dups.length, problems: dups.map((d) => `${d.id} is used by ${d.files.join(' and ')}`) });
  }

  const migDups = L.duplicateMigrationNumbers(files);
  const migDirs = L.findMigrationDirs(files);
  results.push({ name: 'migration numbers', ok: !migDups.length, note: migDirs.length ? migDirs.join(', ') : 'no migrations folder',
    problems: migDups.map((d) => `${d.dir}: number ${d.number} is used by ${d.files.join(' and ')}`) });

  const fileSet = new Set(files);
  const dirSet = new Set(files.flatMap((p) => p.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
  const names = new Set(files.map((p) => p.split('/').pop()));
  const topLevel = new Set(files.map((p) => p.split('/')[0]));
  const exists = (p) => fileSet.has(p) || dirSet.has(p) || existsSync(join(root, p));
  const refProblems = [];
  const docsRead = [];
  for (const doc of L.REFERENCE_DOCS) {
    const text = read(doc);
    if (text == null) continue;
    docsRead.push(doc);
    const docDir = posix.dirname(doc);
    for (const ref of L.referencedPaths(text, topLevel)) {
      const fromDoc = posix.normalize(posix.join(docDir, ref.path));
      const fromRoot = posix.normalize(ref.path);
      const ok = ref.kind === 'name' ? names.has(ref.path) || exists(fromRoot)
        : ref.kind === 'link' ? exists(fromDoc) || exists(fromRoot)
          : exists(fromRoot) || exists(fromDoc);
      if (!ok) refProblems.push(`${doc} names ${ref.path}, which does not exist`);
    }
  }
  results.push({ name: 'paths named in CLAUDE.md, AGENTS.md, docs/README.md', ok: !refProblems.length,
    skipped: docsRead.length ? undefined : 'none of these documents exist', note: docsRead.join(', '), problems: [...new Set(refProblems)] });

  const absProblems = [];
  for (const p of files) {
    if (!L.matchesAny(p, L.ABS_PATH_SCOPE) || L.matchesAny(p, L.ABS_PATH_EXCLUDE)) continue;
    const text = read(p);
    if (text == null || text.includes('\u0000')) continue;
    for (const line of L.absolutePathLines(text)) absProblems.push(`${p}:${line} has a developer absolute path (use a repo-relative path, ~ or an environment variable)`);
  }
  results.push({ name: 'no developer absolute paths in active guidance', ok: !absProblems.length, problems: absProblems });
  return results;
}

export function render(results) {
  const lines = [];
  for (const r of results) {
    lines.push(`${r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.skipped ? ` (${r.skipped})` : r.note ? ` (${r.note})` : ''}`);
    for (const p of r.problems) lines.push(`     ${p}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  lines.push(failed ? `check-repo: ${failed} check(s) failed` : 'check-repo: all checks passed');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const k = process.argv.indexOf('--root');
  let root = resolve(k > 0 ? process.argv[k + 1] : process.cwd());
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (k < 0 && top.status === 0) root = resolve(top.stdout.trim());
  if (!existsSync(root) || !statSync(root).isDirectory()) { console.error(`not a folder: ${root}`); process.exit(2); }
  const results = runChecks(root);
  console.log(render(results));
  process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
}

