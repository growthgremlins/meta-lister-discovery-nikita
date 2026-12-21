import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * scripts/dev/check-repo.mjs: unique decision IDs and migration numbers, existing paths in the entry documents, no
 * developer absolute paths in active guidance. Fixture folders (not git checkouts, so the file walk is used) and the
 * real repository. Scratch folders are named meta-lister-* so test/setup/temp-cleanup.ts removes them.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHECK = path.join(ROOT, 'scripts', 'dev', 'check-repo.mjs');
const LIB = path.join(ROOT, 'scripts', 'dev', 'devflow-lib.mjs');

type Lib = {
  duplicateDecisionIds(paths: string[]): { id: string; files: string[] }[];
  duplicateMigrationNumbers(paths: string[]): { dir: string; number: number; files: string[] }[];
  referencedPaths(md: string, top: Set<string>): { path: string; kind: string }[];
  absolutePathLines(text: string): number[];
};
let L: Lib;
beforeAll(async () => { L = (await import(pathToFileURL(LIB).href)) as Lib; });

function fixture(tag: string, files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), `meta-lister-devflow-${tag}-`));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), text);
  }
  return dir;
}
const check = (args: string[], cwd = ROOT) => {
  const r = spawnSync(process.execPath, [CHECK, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe('check-repo: the pure checks', () => {
  it('finds duplicate decision IDs, D53 and D053 included', () => {
    expect(L.duplicateDecisionIds(['docs/decisions/D053-a.md', 'docs/decisions/D53-b.md', 'docs/decisions/D054-c.md', 'docs/decisions/README.md']))
      .toEqual([{ id: 'D053', files: ['docs/decisions/D053-a.md', 'docs/decisions/D53-b.md'] }]);
  });

  it('finds duplicate migration numbers inside each migrations folder only', () => {
    expect(L.duplicateMigrationNumbers(['src/cloud/migrations/0046_a.ts', 'src/cloud/migrations/0046_b.ts', 'src/cloud/migrations/0047_c.ts',
      'ai/migrations/0046_x.sql', 'src/cloud/migrations/index.ts'])).toEqual([{ dir: 'src/cloud/migrations', number: 46, files: ['src/cloud/migrations/0046_a.ts', 'src/cloud/migrations/0046_b.ts'] }]);
  });

  it('reads path claims from markdown and skips branches, commands, placeholders and URLs', () => {
    const md = [
      'See `docs/ARCHITECTURE.md`, [setup](docs/dev/SETUP.md#first-run) and `CONTRIBUTING.md`.',
      'Branch from `origin/main`; push `task/<n>-<slug>`; run `npm run test:unit`; read `docs/ops/PILOT_CLOUD.md:613`.',
      'Scope: `src/worker/inbox/**`. Upstream: `DREIDAS/dreidas-market-lister`. Web: [x](https://example.com/a.md).',
      'Files: `test/e2e.*` and `src/cloud/migrations/00*.ts`.',
    ].join('\n');
    expect(L.referencedPaths(md, new Set(['docs', 'src', 'test', 'CONTRIBUTING.md']))).toEqual([
      { path: 'docs/dev/SETUP.md', kind: 'link' },
      { path: 'docs/ARCHITECTURE.md', kind: 'code' },
      { path: 'CONTRIBUTING.md', kind: 'name' },
      { path: 'docs/ops/PILOT_CLOUD.md', kind: 'code' },
      { path: 'src/worker/inbox', kind: 'code' },
      // a glob is checked by its folder: test/e2e.* only claims that test/ exists (a top-level folder: skipped)
      { path: 'src/cloud/migrations', kind: 'code' },
    ]);
  });

  it('flags developer absolute paths, not URLs or relative paths', () => {
    const text = [
      'Binary: `C:\\Users\\someone\\.local\\bin\\claude.exe`',
      'cd /c/Users/someone/repo',
      'open "/Users/someone/repo"',
      'ssh box ls /home/opsuser/meta-lister-pilot',
      'C:/Users/x/y',
      'ok: ~/.claude, $HOME/.claude, docs/dev/SETUP.md, https://example.com/home/page, /usr/local/bin',
    ].join('\n');
    expect(L.absolutePathLines(text)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('check-repo: the CLI', () => {
  it('passes a clean fixture and fails each kind of problem, exiting 1', () => {
    const good = fixture('cr-good', {
      'CLAUDE.md': 'Read `AGENTS.md`, `docs/dev/SETUP.md` and [arch](docs/ARCHITECTURE.md). Branch from `origin/main`.\n',
      'AGENTS.md': 'Rules.\n', 'docs/dev/SETUP.md': 'Use ~/.claude.\n', 'docs/ARCHITECTURE.md': 'x\n', 'docs/README.md': 'See [setup](dev/SETUP.md).\n',
      'docs/decisions/D001-a.md': 'a\n', 'docs/decisions/D002-b.md': 'b\n', 'src/cloud/migrations/0001_init.ts': 'x\n', 'src/cloud/migrations/0002_b.ts': 'x\n',
      '.claude/supervisor/x.md': 'C:\\Users\\someone\\ is allowed in the supervisor\n',
    });
    const ok = check(['--root', good]);
    expect(ok.out).toContain('PASS decision IDs');
    expect(ok.out).toContain('PASS migration numbers (src/cloud/migrations)');
    expect(ok.out).toContain('PASS paths named in CLAUDE.md, AGENTS.md, docs/README.md (CLAUDE.md, AGENTS.md, docs/README.md)');
    expect(ok.out).toContain('PASS no developer absolute paths');
    expect(ok.status, ok.out).toBe(0);

    const bad = fixture('cr-bad', {
      'CLAUDE.md': 'Read `docs/dev/MISSING.md` and `AGENTS.md`.\n',
      'docs/decisions/D053-a.md': 'a\n', 'docs/decisions/D053-b.md': 'b\n',
      'src/cloud/migrations/0047_a.ts': 'x\n', 'src/cloud/migrations/0047_b.ts': 'x\n',
      '.claude/skills/x/SKILL.md': 'cd /c/Users/someone/repo\n', 'scripts/dev/x.mjs': '// /home/someone/repo\n',
    });
    const r = check(['--root', bad]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('FAIL decision IDs');
    expect(r.out).toContain('D053 is used by docs/decisions/D053-a.md and docs/decisions/D053-b.md');
    expect(r.out).toContain('src/cloud/migrations: number 47 is used by');
    expect(r.out).toContain('CLAUDE.md names docs/dev/MISSING.md, which does not exist');
    expect(r.out).toContain('CLAUDE.md names AGENTS.md, which does not exist');
    expect(r.out).toContain('.claude/skills/x/SKILL.md:1 has a developer absolute path');
    expect(r.out).toContain('scripts/dev/x.mjs:1 has a developer absolute path');
    expect(r.out).toContain('check-repo: 4 check(s) failed');
  });

  it('skips the decision check when docs/decisions/ is missing, and documents that are missing', () => {
    const r = check(['--root', fixture('cr-skip', { 'src/a.ts': 'x\n' })]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('SKIP decision IDs (docs/decisions/ not present)');
    expect(r.out).toContain('SKIP paths named in CLAUDE.md, AGENTS.md, docs/README.md (none of these documents exist)');
  });

  it('outside a git checkout, the build output in dist/ is not read (issue #24)', () => {
    const r = check(['--root', fixture('cr-dist', {
      'src/cloud/migrations/0001_init.ts': 'x\n',
      'dist/cloud/migrations/0001_init.js': 'x\n', 'dist/cloud/migrations/0001_init.js.map': '{}\n',
    })]);
    expect(r.out).toContain('PASS migration numbers (src/cloud/migrations)');
    expect(r.status, r.out).toBe(0);
  });

  it('the repository itself passes', () => {
    const r = check([]);
    expect(r.status, r.out).toBe(0);
  });
});
