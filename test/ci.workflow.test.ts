import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Rules for the GitHub Actions workflows. The files are read as plain text, so no YAML library is needed.
// Owner, 2026-12-07 (#378): CI must fit inside the 3,000 Actions minutes the Team plan includes. The required check is one
// cheap job; the full Linux tests and the VM rehearsal run only when asked for (the full-ci label, or by hand).
const read = (name: string) => readFileSync(`.github/workflows/${name}`, 'utf8').replace(/\r\n/g, '\n');
const FILES = ['ci.yml', 'full-tests.yml', 'vm-rehearsal.yml'] as const;
const ci = read('ci.yml');
const full = read('full-tests.yml');
const vm = read('vm-rehearsal.yml');

const jobsOf = (workflow: string) => workflow.split(/^jobs:\n/m)[1] ?? '';
const jobIds = (workflow: string) => [...jobsOf(workflow).matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]!);
/** The text of one job, from its id line up to the next job's. */
const job = (workflow: string, id: string): string => {
  const jobs = jobsOf(workflow);
  const start = jobs.search(new RegExp(`^ {2}${id}:$`, 'm'));
  if (start < 0) throw new Error(`no job ${id}`);
  const next = jobs.slice(start + 1).search(/^ {2}[\w-]+:$/m);
  return next < 0 ? jobs.slice(start) : jobs.slice(start, start + 1 + next);
};
/** The `on:` block. */
const triggers = (workflow: string) => /^on:\n((?: {2}.*\n|\n)*)/m.exec(workflow)?.[1] ?? '';

describe('every workflow', () => {
  it.each(FILES)('%s pins every action to a full commit SHA and names its release tag in a comment', (name) => {
    const uses = [...read(name).matchAll(/^[ \t]*(?:-[ \t]+)?uses:[ \t]*(\S+)(.*)$/gm)];
    expect(uses.length).toBeGreaterThanOrEqual(2);
    for (const [line, ref, comment] of uses) {
      expect(ref, line).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(comment, line).toMatch(/^[ \t]+# v\d+\.\d+\.\d+$/);
    }
  });

  it.each(FILES)('%s reads the code and nothing else', (name) => {
    expect(read(name)).toMatch(/^permissions:\n  contents: read\n/m);
    expect(read(name)).not.toMatch(/:[ \t]*write[ \t]*$/m);
  });

  it.each(FILES)('%s cancels superseded pull request runs and gives every job a time limit', (name) => {
    const w = read(name);
    expect(w).toMatch(/^concurrency:\n  group: .+\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
    expect(jobIds(w).length).toBeGreaterThan(0);
    expect([...jobsOf(w).matchAll(/^    timeout-minutes: \d+$/gm)]).toHaveLength(jobIds(w).length);
  });

  it.each(FILES)('%s never runs on a push (a checkpoint push costs nothing)', (name) => {
    expect(triggers(read(name))).not.toMatch(/^ {2}push:/m);
    expect(triggers(read(name))).toMatch(/^ {2}workflow_dispatch:\n/m);
  });

  it.each(FILES)('%s uses the same Node version as the dev PC', (name) => {
    const versions = [...read(name).matchAll(/^ +node-version: (.+)$/gm)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) expect(v).toBe('22.17.1');
  });
});

describe('the label-started workflows', () => {
  it.each([['full-tests.yml', full], ['vm-rehearsal.yml', vm]] as const)(
    '%s: another label (status:needs-review) never cancels a full-ci run: the label name is part of the group',
    (_name, w) => {
      const prefix = _name === 'full-tests.yml' ? 'full-tests' : 'vm-rehearsal';
      expect(w).toContain(
        `\n  group: ${prefix}-\${{ github.event_name == 'pull_request' && format('pr-{0}-{1}', github.event.pull_request.number, github.event.label.name) || format('run-{0}', github.run_id) }}\n`,
      );
    },
  );
});

describe('ci.yml: the required "CI result" check, cheap enough for the included minutes', () => {
  it('runs on pull requests (also when one is marked ready) and by hand, with no path filter', () => {
    expect(triggers(ci)).toBe('  pull_request:\n    types: [opened, reopened, synchronize, ready_for_review]\n  workflow_dispatch:\n\n');
    // A required check that a path filter skipped would leave a pull request waiting forever.
    expect(ci).not.toMatch(/^ *paths(-ignore)?:/m);
  });

  it('cancels a run only when a newer event of the same pull request replaces it', () => {
    expect(ci).toContain(
      "\n  group: ci-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}\n",
    );
  });

  it('is one job named "CI result" that does nothing on a draft pull request', () => {
    expect(jobIds(ci)).toEqual(['result']);
    const block = job(ci, 'result');
    expect(block).toContain('\n    name: CI result\n');
    expect(block).toContain("\n    if: ${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}\n");
    expect(block).toContain('\n    timeout-minutes: 10\n');
  });

  it('runs the repo checks, the typecheck, the build and the AI Training checks', () => {
    expect(ci).toContain('if [ -f scripts/dev/check-repo.mjs ]; then\n            node scripts/dev/check-repo.mjs\n');
    expect(ci).toContain('run: npm run typecheck\n');
    expect(ci).toContain('run: npm run build\n');
    expect(ci).toContain('working-directory: ai-training\n        run: npm run typecheck\n');
    expect(ci).toContain('working-directory: ai-training\n        run: npm test\n');
  });

  it('installs no browser and runs no test suite of the main package (those cost the minutes)', () => {
    expect(ci).not.toContain('playwright install');
    expect(ci).not.toMatch(/npm run test:(unit|pg|e2e|ci)/);
    expect(ci).not.toContain('services:');
  });

  it('skips the install, typecheck, build and AI Training only when every changed file is Markdown, never the repo checks', () => {
    const steps = job(ci, 'result').split(/\n {6}- name: /).slice(1);
    const named = (prefix: string) => steps.find((s) => s.startsWith(prefix)) ?? '';
    const changes = named('Which files changed');
    // --no-renames: a rename from src/x.ts to docs/x.md lists both names, so it is not "only Markdown".
    expect(changes).toContain("files=$(git diff --no-renames --name-only HEAD^1 HEAD 2>/dev/null) || files=''");
    // A here-string, not a pipe: under pipefail grep -q stopping early would kill the writer (exit 141) and the `!`
    // would turn that into "only Markdown".
    expect(changes).toContain("! grep -vqE '\\.md$' <<<\"$files\"");
    expect(changes).not.toMatch(/\| *grep/);
    expect(named('node scripts/dev/check-repo.mjs')).not.toContain('docs_only');
    expect(named('Install dependencies')).toContain("steps.changes.outputs.docs_only != 'true'");
  });

  it('caches npm only when it installs, so a Markdown-only run never saves an empty cache under the lockfile key', () => {
    expect(job(ci, 'result')).toContain("\n          cache: ${{ steps.changes.outputs.docs_only != 'true' && 'npm' || '' }}\n");
  });
});

describe('full-tests.yml: the full Linux tests, only when asked for', () => {
  it('starts when the full-ci label is added to a pull request, or by hand', () => {
    expect(triggers(full)).toBe('  pull_request:\n    types: [labeled]\n  workflow_dispatch:\n\n');
    for (const id of jobIds(full)) {
      expect(job(full, id), id).toContain("\n    if: ${{ github.event_name == 'workflow_dispatch' || github.event.label.name == 'full-ci' }}\n");
    }
  });

  it('is not the required check', () => {
    expect(full).not.toContain('CI result');
  });

  it('runs the unit, Postgres and e2e suites and the measure smoke, each suite in one job', () => {
    expect(jobIds(full)).toEqual(['unit', 'postgres', 'e2e']);
    expect(job(full, 'unit')).toContain('run: npm run test:unit\n');
    expect(job(full, 'postgres')).toContain('run: npm run test:pg\n');
    expect(job(full, 'postgres')).toContain('TEST_DATABASE_URL: postgres://postgres:ci-only-not-secret@localhost:5432/postgres\n');
    expect(job(full, 'e2e')).toContain('run: npm run build\n');
    expect(job(full, 'e2e')).toContain('node scripts/check-measure-smoke.mjs');
    expect(full).not.toContain('matrix');
  });

  it('pins the Postgres service image by digest and names the tag in a comment', () => {
    expect(full).toMatch(/# postgres:18\.6-trixie[^\n]*\n +image: postgres@sha256:[0-9a-f]{64}\n/);
  });

  it('keeps the privileged and systemd tests required, never skipped', () => {
    expect(job(full, 'unit')).toContain("DREIDAS_REQUIRE_PRIVILEGED_TESTS: '1'");
    expect(job(full, 'e2e')).toContain("DREIDAS_REQUIRE_PRIVILEGED_TESTS: '1'");
    expect(job(full, 'e2e')).toContain("DREIDAS_REQUIRE_SYSTEMD_TESTS: '1'");
  });

  it('runs the e2e tests on a group-writable checkout under umask 0002, as on the G10 (ext-test-umask, W2h)', () => {
    expect(job(full, 'e2e')).toMatch(
      /- name: End-to-end tests on Linux \(PGlite\)\n(?: {8}.+\n)*? {8}shell: bash\n {8}run: \|\n {10}umask 0002\n {10}chmod -R g\+w test\/fixtures\/extensions\n {10}npm run test:e2e\n/,
    );
  });

  it('gives each suite a time limit that fits one job on a slow runner', () => {
    expect(job(full, 'unit')).toContain('\n    timeout-minutes: 60\n');
    expect(job(full, 'postgres')).toContain('\n    timeout-minutes: 20\n');
    expect(job(full, 'e2e')).toContain('\n    timeout-minutes: 50\n');
  });

  it('keeps the test device key file and the browser profiles out of uploaded evidence', () => {
    expect(full).toContain('!evidence/runs/**/worker-data/identity.json');
    expect(full).toContain('!evidence/runs/**/worker-data/profiles/**');
  });
});

describe('vm-rehearsal.yml: only when asked for', () => {
  it('starts when full-ci is added to a pull request that touches its paths, or by hand', () => {
    expect(triggers(vm)).toMatch(/^ {2}workflow_dispatch:\n {2}pull_request:\n {4}types: \[labeled\]\n {4}paths:\n/);
    expect(job(vm, 'rehearsal')).toContain("\n    if: ${{ github.event_name == 'workflow_dispatch' || github.event.label.name == 'full-ci' }}\n");
  });
});
