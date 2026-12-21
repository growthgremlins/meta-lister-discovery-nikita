import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const RUNBOOK = 'docs/ops/G10_DAY1_RUNBOOK.md';
const RESCUE = 'docs/ops/RESCUE.md';
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

const RUNBOOK_STEPS = [
  'What you need',
  'Before the box arrives: build the release on the dev PC',
  'Unbox and write down what is in the box',
  'BIOS settings',
  'Install Ubuntu Server on the box',
  'Prepare the host and do a first power-cut check',
  'Create the worker VM',
  'Install the worker in the VM',
  'Start the test cloud and testmarket on the dev PC',
  'Pair the worker with the cloud',
  'Add two test accounts and sign them in',
  'Run one job for each account',
  'Reboot the VM and check both sign-ins survived',
  'Record the numbers',
  'Memory benchmark with 1, 2, 4 and 8 browser profiles',
  'Power-cut test with everything running',
  'Finish: snapshot, results and clean-up',
];

const RESCUE_SECTIONS = [
  'First checks',
  'The VM will not boot',
  'No SSH access to the VM',
  'The worker keeps restarting',
  'An account says NEEDS_ATTENTION',
  'Pair again or replace the box',
  'Take a snapshot',
  'Restore the VM from a snapshot',
  'Roll back to the previous release',
  'Rebuild the VM from scratch',
  'The box stays off after a power cut',
];

describe('G10 day-1 runbook and rescue notes', () => {
  it('the runbook has the day-1 steps, numbered and in order', () => {
    const headings = [...read(RUNBOOK).matchAll(/^## (\d+)\. (.+)$/gm)];
    expect(headings.map((m) => Number(m[1]))).toEqual(RUNBOOK_STEPS.map((_, i) => i + 1));
    expect(headings.map((m) => m[2])).toEqual(RUNBOOK_STEPS);
  });

  it('the rescue notes have every section the runbook and the scripts send people to', () => {
    expect([...read(RESCUE).matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual(RESCUE_SECTIONS);
    const cited = new Set<string>();
    for (const file of [RUNBOOK, 'ops/host/create-vm.sh', 'ops/vm/pair-worker.sh']) {
      for (const m of read(file).matchAll(/RESCUE\.md '([^']+)'/g)) cited.add(m[1]!);
    }
    expect(cited.size).toBeGreaterThanOrEqual(5);
    for (const section of cited) expect(RESCUE_SECTIONS, `RESCUE.md section '${section}'`).toContain(section);
  });

  it('every repo file and npm script the documents mention exists', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    // Files the pilot-cloud and remote-enrollment plans add; the runbook only uses them when those plans are built.
    const fromOtherPlans = new Set(['docs/ops/PILOT_CLOUD.md', 'scripts/pilot-vm-trust.sh', 'src/cloud/dashboard/enroll-page.ts']);
    for (const doc of [RUNBOOK, RESCUE]) {
      const text = read(doc);
      const files = [...text.matchAll(/\b((?:ops|scripts|docs|src)\/[A-Za-z0-9_./-]+\.(?:sh|mjs|ts|md|service|template))\b/g)].map((m) => m[1]!);
      expect(files.length, doc).toBeGreaterThan(0);
      for (const file of files.filter((f) => !fromOtherPlans.has(f))) expect(existsSync(path.join(root, file)), `${doc} mentions ${file}`).toBe(true);
      for (const m of text.matchAll(/npm run ([a-z:]+)/g)) expect(pkg.scripts[m[1]!], `${doc} mentions npm run ${m[1]}`).toBeDefined();
    }
  });

  it('never tells anyone to expose the browser or open the dealership network', () => {
    for (const doc of [RUNBOOK, RESCUE]) {
      expect(read(doc), doc).not.toMatch(/remote-debugging|port[ -]?forward|DNAT|PREROUTING/i);
    }
  });
});

describe('GHL integration spec (issue #26)', () => {
  it('every §18.1 row that names an HTTP status says where that status meaning comes from', () => {
    const section = read('docs/specs/GHL_INTEGRATION_SPEC.md').split(/^### 18\.1 .*$/m)[1]!.split(/^### /m)[0]!;
    const rows = section.split('\n').filter((line) => line.startsWith('|')).slice(2);
    const statusRows = rows.filter((row) => /\b[1-5]\d\d\b/.test(row.split('|')[1]!));
    expect(statusRows.length).toBeGreaterThanOrEqual(10);
    // An Appendix A claim tag such as [CO27·D], the "(inferred)" label, or a status the row itself calls undocumented.
    for (const row of statusRows) expect(row, row).toMatch(/\[[A-Z]{2}\d{2}·[DIU]\]|\(inferred\)|undocumented/);
  });
});
