import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COMMIT_EVIDENCE_SETTING, commitEvidenceRequested, refreshCommittedEvidence, RehearsalEvidence, trackedChanges, trackedState } from './pilot-rehearsal-evidence.js';

// TESTS ONLY. The evidence rules of the pilot rehearsal (test/e2e.pilot-rehearsal.test.ts), checked without running
// the rehearsal: the committed evidence folder is replaced only when the operator asks for it and never left
// half-replaced, and the tracked-file check sees every change to a tracked file and nothing else.

const made: string[] = [];
const scratch = (tag: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), `meta-lister-rehearsal-evidence-${tag}-`));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(root: string, rel: string, text: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function filesOf(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

/** A run folder with evidence, box-local files and process logs, the way the rehearsal leaves one. */
function runFolder(): string {
  const run = scratch('run');
  put(run, 'summary.md', '# summary\n');
  put(run, 'events.jsonl', '{}\n');
  put(run, 'shots/plans-1280.jpg', 'jpeg bytes');
  put(run, 'cloud-1-first-start.log', 'a log line\n');
  put(run, 'worker-a-1.log', 'a log line\n');
  put(run, 'worker-data-a/identity.json', '{"device":"secret"}');
  put(run, 'worker-data-a/evidence/job.json', '{}');
  put(run, 'notes.txt', 'not an evidence file type');
  return run;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=rehearsal-test', '-c', 'user.email=rehearsal@test.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

describe('pilot rehearsal evidence rules (tests only)', () => {
  it('refreshes the committed folder only when META_LISTER_REHEARSAL_COMMIT_EVIDENCE is exactly 1', () => {
    expect(COMMIT_EVIDENCE_SETTING).toBe('META_LISTER_REHEARSAL_COMMIT_EVIDENCE');
    expect(commitEvidenceRequested({})).toBe(false);
    for (const v of ['', '0', 'true', 'yes', ' 1', '1 ']) expect(commitEvidenceRequested({ [COMMIT_EVIDENCE_SETTING]: v }), `"${v}"`).toBe(false);
    expect(commitEvidenceRequested({ [COMMIT_EVIDENCE_SETTING]: '1' })).toBe(true);
  });

  it('replaces the committed folder with the run evidence, without box files or process logs', () => {
    const run = runFolder();
    const target = path.join(scratch('committed'), 'pilot-rehearsal-testmarket');
    put(target, 'from-an-earlier-run.json', '{}');
    const r = refreshCommittedEvidence(run, target, () => []);
    expect(r.findings).toEqual([]);
    expect(r.copied).toEqual(['events.jsonl', 'shots/plans-1280.jpg', 'summary.md']);
    expect(filesOf(target)).toEqual(['events.jsonl', 'shots/plans-1280.jpg', 'summary.md']);
  });

  it('scans the staged copy and leaves the committed folder exactly as it was when the scan finds something', () => {
    const run = runFolder();
    const target = path.join(scratch('committed'), 'pilot-rehearsal-testmarket');
    put(target, 'summary.md', 'the earlier run\n');
    put(target, 'shots/plans-1280.jpg', 'earlier jpeg');
    const scanned: { dir: string; files: string[] }[] = [];
    const r = refreshCommittedEvidence(run, target, (dir) => {
      scanned.push({ dir, files: filesOf(dir) });
      return [{ file: 'summary.md', kind: 'known-secret' }];
    });
    expect(r.findings).toHaveLength(1);
    expect(r.copied).toEqual([]);
    expect(scanned).toHaveLength(1);
    expect(path.resolve(scanned[0]!.dir)).not.toBe(path.resolve(target));
    expect(scanned[0]!.files).toEqual(['events.jsonl', 'shots/plans-1280.jpg', 'summary.md']);
    expect(existsSync(scanned[0]!.dir), 'the staging folder is removed').toBe(false);
    expect(filesOf(target)).toEqual(['shots/plans-1280.jpg', 'summary.md']);
    expect(readFileSync(path.join(target, 'summary.md'), 'utf8')).toBe('the earlier run\n');
    expect(readFileSync(path.join(target, 'shots/plans-1280.jpg'), 'utf8')).toBe('earlier jpeg');
  });

  it('reports a replacement that fails instead of throwing it, and removes the staging folder', () => {
    // The committed folder cannot be replaced here: its parent is a file. On Windows the same happens when a shell has
    // its current folder inside the committed folder (EBUSY) or a program holds one of its files open.
    const run = runFolder();
    const blocker = path.join(scratch('blocked'), 'a-file');
    writeFileSync(blocker, 'not a folder');
    const target = path.join(blocker, 'pilot-rehearsal-testmarket');
    let staged = '';
    const r = refreshCommittedEvidence(run, target, (dir) => {
      staged = dir;
      return [];
    });
    expect(r.copied).toEqual([]);
    expect(r.findings).toEqual([]);
    expect(r.error, 'the failure is returned to the caller').toEqual(expect.any(String));
    expect(staged).not.toBe('');
    expect(existsSync(staged), 'the staging folder is removed').toBe(false);
  });

  it('a check after the run can fail a gate that passed, but never passes one, wakes a NOT RUN or replaces a first error', () => {
    const ev = new RehearsalEvidence('evidence-rules-unit');
    made.push(ev.dir);
    ev.pass('F13', { lead_id: 'lead_1' });
    ev.amend('F13', { by_hand: 0, scheduled: 1 });
    expect(ev.state('F13')).toBe('PASS');
    expect(ev.all().find((g) => g.id === 'F13')!.counts).toEqual({ lead_id: 'lead_1', by_hand: 0, scheduled: 1 });
    ev.amend('F13', { by_hand: 2 }, 'asked for by hand');
    expect(ev.state('F13')).toBe('FAIL');
    expect(ev.all().find((g) => g.id === 'F13')!.error).toBe('asked for by hand');
    ev.fail('R04', 'the first error');
    ev.amend('R04', { reads: 0 }, 'a later error');
    expect(ev.all().find((g) => g.id === 'R04')!.error).toBe('the first error');
    ev.amend('F01', { x: 1 }, 'not run');
    expect(ev.state('F01')).toBe('NOT RUN');
    expect(ev.all().find((g) => g.id === 'F01')!.counts).toEqual({});
  });

  it('the tracked-file check sees every change to a tracked file and ignores untracked and ignored files', () => {
    const repo = scratch('repo');
    git(repo, 'init', '-q');
    put(repo, '.gitignore', 'evidence/runs/\n*.log\n');
    put(repo, 'kept.md', 'one\n');
    put(repo, 'committed/summary.md', 'earlier\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'start');
    const clean = trackedState(repo);
    expect(clean).toEqual({});

    // What a default run writes: its ignored run folder and, at most, untracked files. No tracked change.
    put(repo, 'evidence/runs/r1/summary.md', '# run\n');
    put(repo, 'committed/cloud-1.log', 'ignored\n');
    put(repo, 'untracked.txt', 'new\n');
    expect(trackedChanges(clean, trackedState(repo))).toEqual([]);

    // A tracked file changed, then changed again (same git status letters, new bytes), then one deleted.
    put(repo, 'kept.md', 'two\n');
    const once = trackedState(repo);
    expect(trackedChanges(clean, once)).toEqual(['kept.md']);
    put(repo, 'kept.md', 'three\n');
    const twice = trackedState(repo);
    expect(trackedChanges(once, twice)).toEqual(['kept.md']);
    rmSync(path.join(repo, 'committed', 'summary.md'));
    const now = trackedState(repo);
    expect(trackedChanges(clean, now)).toEqual(['committed/summary.md', 'kept.md']);
    // The one folder an operator's refresh may change is left out only when asked.
    expect(trackedChanges(clean, now, 'committed/')).toEqual(['kept.md']);
    // A staged change counts too.
    git(repo, 'add', 'kept.md');
    expect(trackedChanges(twice, trackedState(repo))).toEqual(['committed/summary.md', 'kept.md']);
  });
});
