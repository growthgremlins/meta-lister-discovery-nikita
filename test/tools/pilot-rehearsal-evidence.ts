import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { release, tmpdir, type } from 'node:os';
import path from 'node:path';
import { Evidence } from '../helpers/evidence.js';
import { NEVER_EVIDENCE } from '../helpers/secret-scan.js';

// TESTS ONLY (test/e2e.pilot-rehearsal.test.ts). The rehearsal's gate catalog and its evidence: every gate starts as
// NOT RUN and becomes PASS or FAIL with its real counts, so a run that stops early still says exactly what it did not
// reach. docs/ops/PILOT_REHEARSAL.md describes the same gates; the test checks the two lists match.
//
// A run writes its evidence only to the ignored evidence/runs/<run>/. The committed copy
// (00_COMMAND_CENTER/evidence/pilot-rehearsal-testmarket/) is replaced only on an operator's explicit refresh
// (META_LISTER_REHEARSAL_COMMIT_EVIDENCE=1), and the rehearsal checks that it changed no other tracked file.
// test/tools/pilot-rehearsal-evidence.test.ts checks these rules without running the rehearsal.

export type GateState = 'PASS' | 'FAIL' | 'NOT RUN';

export interface GateDef {
  id: string;
  title: string;
}

/** The flow gates (F) and the recovery gates (R), in the order the brief names them. */
export const GATES: readonly GateDef[] = [
  { id: 'F01', title: 'Tenant and dealership created (admin CLI)' },
  { id: 'F02', title: 'Website source added (admin API)' },
  { id: 'F03', title: '"Test this website" preview: vehicles found, nothing imported' },
  { id: 'F04', title: 'First import of the fixture dealer site' },
  { id: 'F05', title: 'Listing policy APPROVE (dashboard, CSRF) and the first plan approved' },
  { id: 'F06', title: 'GHL link (CLI): create, mapping, token from a temp file, verify (SIMULATED GHL)' },
  { id: 'F07', title: 'Box paired with a one-time code (dist worker pair)' },
  { id: 'F08', title: 'Salesperson account added (admin CLI)' },
  { id: 'F09', title: 'Remote sign-in through the dashboard screen viewer (testmarket fixture user)' },
  { id: 'F10', title: 'Session health READY (account READY, session LOGGED_IN)' },
  { id: 'F11', title: 'Plans approved and published; the testmarket oracle confirms every listing' },
  { id: 'F12', title: 'Synthetic buyer inquiry sent on testmarket' },
  { id: 'F13', title: 'Scheduled inbox sync (no button) captures it as a lead with attribution' },
  { id: 'F14', title: 'Lead to GHL: contact, then opportunity in the mapped pipeline and stage' },
  { id: 'F15', title: 'Availability in the location timezone' },
  { id: 'F16', title: 'Explicitly approved synthetic booking (admin API, approved by the operator)' },
  { id: 'F17', title: 'BOOKED only after the read-back; the booking status shows it' },
  { id: 'F18', title: 'Website price change updates the listing' },
  { id: 'F19', title: 'Vehicle removed from the website is retired' },
  { id: 'R01', title: 'Repeated delivery (inquiry, booking request) and a repeated listing request create no duplicates' },
  { id: 'R02', title: 'Cloud killed mid-flow and restarted: continues, nothing corrupted or repeated' },
  { id: 'R03', title: 'Restarted worker keeps its profile (still signed in) and its journal' },
  { id: 'R04', title: 'Lost GHL acknowledgement: UNKNOWN, settled by a read, one appointment' },
  { id: 'R05', title: 'Second dealership in another tenant cannot see or change the first one' },
  { id: 'R06', title: 'Revoking the account and then the box stops further jobs' },
];

/** Never run by this rehearsal, whatever the result. Listed in every summary. */
export const NEVER_RUN: readonly string[] = [
  'G10 (the real dealership mini PC): not touched. This rehearsal runs on the development machine only.',
  'cloudhost: not touched.',
  'LIVE GHL: not called. Every GHL call went to the in-process fake GHL (SIMULATED GHL, sandbox links, write mode TESTMARKET).',
  'Live Facebook Marketplace publishing and live Marketplace inbox: not run. Listings and buyer messages are on testmarket (TESTMARKET).',
  'The pilot cloud: not deployed, not seeded, not contacted.',
];

interface GateRecord extends GateDef {
  state: GateState;
  counts: Record<string, unknown>;
  error?: string;
  ms?: number;
}

export interface Versions {
  release: Record<string, unknown>;
  node: string;
  protocolVersion: number;
  migrations: string[];
  machine: string;
}

export function gitInfo(): { sha: string; short: string; branch: string; dirty: boolean } {
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', args, { encoding: 'utf8' }).trim();
    } catch {
      return 'unknown';
    }
  };
  const sha = git('rev-parse', 'HEAD');
  return { sha, short: sha.slice(0, 7), branch: git('branch', '--show-current'), dirty: git('status', '--porcelain').length > 0 };
}

/** The identifiers `npm run release` would write to RELEASE.json for this tree (no tarball is made). */
export function releaseStyleIds(): Record<string, unknown> {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { name: string; version: string };
  const g = gitInfo();
  return {
    name: `${pkg.name}-${pkg.version}-${g.short}${g.dirty ? '-dirty' : ''}`,
    version: pkg.version,
    git_sha: g.sha,
    branch: g.branch,
    dirty: g.dirty,
    built_with_node: process.version,
    note: 'RELEASE-style identifiers of the tree this rehearsal compiled (npm run build); no release tarball was made',
  };
}

export class RehearsalEvidence {
  readonly ev: Evidence;
  private readonly gates = new Map<string, GateRecord>();
  readonly notes: string[] = [];
  private readonly started = Date.now();

  constructor(name: string) {
    this.ev = new Evidence(name);
    for (const g of GATES) this.gates.set(g.id, { ...g, state: 'NOT RUN', counts: {} });
  }

  get dir(): string {
    return this.ev.dir;
  }

  record(step: string, data: unknown = {}): void {
    this.ev.record(step, data);
  }

  state(id: string): GateState {
    return this.gate(id).state;
  }

  private gate(id: string): GateRecord {
    const g = this.gates.get(id);
    if (!g) throw new Error(`unknown gate ${id}`);
    return g;
  }

  pass(id: string, counts: Record<string, unknown>, ms?: number): void {
    const g = this.gate(id);
    Object.assign(g, { state: 'PASS', counts, ms });
    this.ev.gate(id, g.title, true, counts);
  }

  fail(id: string, error: string, counts: Record<string, unknown> = {}, ms?: number): void {
    const g = this.gate(id);
    Object.assign(g, { state: 'FAIL', counts, error, ms });
    this.ev.gate(id, g.title, false, { error, ...counts });
  }

  /**
   * Adds counts that are known only after the flow (the database is read after the clean stop) to a gate that ran.
   * With an error a PASS becomes FAIL: a later check can fail a gate, never pass one, never wake a NOT RUN and never
   * replace the error a FAIL already has (the later error is still recorded in events.jsonl).
   */
  amend(id: string, counts: Record<string, unknown>, error?: string): void {
    const g = this.gate(id);
    if (g.state === 'NOT RUN') return;
    Object.assign(g.counts, counts);
    this.ev.record('gate.amended', { gate: id, ...counts, ...(error ? { error } : {}) });
    if (error && g.state === 'PASS') {
      Object.assign(g, { state: 'FAIL', error });
      this.ev.gate(id, g.title, false, { error, ...g.counts });
    }
  }

  writeJson(name: string, data: unknown): void {
    writeFileSync(path.join(this.dir, name), `${JSON.stringify(data, null, 2)}\n`);
  }

  all(): GateRecord[] {
    return [...this.gates.values()];
  }

  writeSummary(versions: Versions | null, extra: string[] = []): string {
    const gates = this.all();
    const tally = (s: GateState) => gates.filter((g) => g.state === s).length;
    const fmt = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
    const lines = [
      `# Pilot rehearsal (TESTMARKET, SIMULATED GHL): run ${this.ev.runId}`,
      '',
      '**Labels.** Every result here is TESTMARKET (owned test marketplace) and SIMULATED GHL (an in-process fake GHL on',
      'loopback). It is a REHEARSAL on the development machine, not a G10 run, not live Marketplace publishing, not a',
      'live Marketplace inbox and not live GHL.',
      '',
      `- Started: ${new Date(this.started).toISOString()}  Finished: ${new Date().toISOString()}  (${Math.round((Date.now() - this.started) / 1000)} s)`,
      `- Result: ${tally('PASS')} PASS, ${tally('FAIL')} FAIL, ${tally('NOT RUN')} NOT RUN of ${gates.length} gates`,
    ];
    if (versions) {
      lines.push(
        `- Release-style id: \`${fmt(versions.release['name'])}\` (git ${fmt(versions.release['git_sha'])}, branch ${fmt(versions.release['branch'])})`,
        `- Components: Node ${versions.node}; protocol version ${versions.protocolVersion}; ${versions.migrations.length} migrations applied (${versions.migrations.join(', ')})`,
        `- Machine: ${versions.machine}`,
      );
    } else {
      lines.push(`- Machine: ${type()} ${release()}, Node ${process.version}`);
    }
    lines.push('', '| Gate | Check | Result | Counts |', '|---|---|---|---|');
    for (const g of gates) {
      const counts = Object.entries(g.counts)
        .map(([k, v]) => `${k}=${fmt(v)}`)
        .join('; ')
        .replace(/\|/g, '/');
      lines.push(`| ${g.id} | ${g.title} | ${g.state} | ${counts || (g.error ? '' : '-')}${g.error ? ` ERROR: ${g.error.replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 300)}` : ''} |`);
    }
    lines.push('', '## NOT RUN (by design)', '', ...NEVER_RUN.map((n) => `- ${n}`));
    if (this.notes.length > 0) lines.push('', '## Notes', '', ...this.notes.map((n) => `- ${n}`));
    if (extra.length > 0) lines.push('', ...extra);
    lines.push(
      '',
      'Every step with timestamps and ids is in `events.jsonl`; sanitized database evidence is `db-evidence.json`; the',
      "oracle is `oracle-final.json`; the fake GHL's writes and reads (with the read that settled the lost acknowledgement)",
      'are `fake-ghl.json`; the secret scan is `secret-scan.json`; screenshots are in `shots/`. The process logs',
      '(`cloud-*.log`, `testmarket.log`, `worker-*.log`) stay in the run folder `evidence/runs/<run>/` and are never committed.',
    );
    const file = path.join(this.dir, 'summary.md');
    writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
  }
}

/** The operator's explicit refresh of the committed evidence folder (docs/ops/PILOT_REHEARSAL.md). */
export const COMMIT_EVIDENCE_SETTING = 'META_LISTER_REHEARSAL_COMMIT_EVIDENCE';

/** True only for exactly `1`: any other value, or none, leaves the committed folder as it is. */
export function commitEvidenceRequested(env: Record<string, string | undefined> = process.env): boolean {
  return env[COMMIT_EVIDENCE_SETTING] === '1';
}

/**
 * The tracked files that differ from HEAD or the index (`git status --porcelain`, untracked files left out), each with
 * its status letters and the SHA-256 of its bytes, so a second change to a file that was already changed shows too.
 * Untracked and ignored files are left out on purpose: a run writes to the ignored evidence/runs/ and to temp folders.
 */
export function trackedState(cwd = process.cwd()): Record<string, string> {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const top = git('rev-parse', '--show-toplevel').trim();
  const tokens = git('status', '--porcelain=v1', '-z', '--untracked-files=no').split('\0');
  const state: Record<string, string> = {};
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3); // porcelain paths are always relative to the repository root
    if (/[RC]/.test(xy)) i++; // a rename or copy: its original path follows as its own token
    const full = path.join(top, file);
    const bytes = existsSync(full) && statSync(full).isFile() ? createHash('sha256').update(readFileSync(full)).digest('hex') : 'deleted';
    state[file] = `${xy} ${bytes}`;
  }
  return state;
}

/** The tracked files whose state differs between two `trackedState` reads, sorted; `except` leaves one folder out. */
export function trackedChanges(before: Record<string, string>, after: Record<string, string>, except?: string): string[] {
  const files = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...files].filter((f) => before[f] !== after[f] && !(except !== undefined && f.startsWith(except))).sort();
}

/** Evidence that may be committed: no process logs, nothing in NEVER_EVIDENCE, no box-local folder. */
const COPY = /\.(md|json|jsonl|jpg|png)$/i;

function committableFiles(runDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(runDir, full).split(path.sep).join('/');
      const isDir = statSync(full).isDirectory();
      if (NEVER_EVIDENCE.some((re) => re.test(isDir ? `${rel}/` : rel))) continue;
      if (/^worker-data(?:-[a-z0-9-]+)?(\/|$)/.test(rel)) continue; // box-local files stay on the box
      if (isDir) {
        walk(full);
        continue;
      }
      if (COPY.test(name)) files.push(rel);
    }
  };
  if (existsSync(runDir)) walk(runDir);
  return files;
}

/**
 * The operator's refresh of the committed evidence folder. The run's committable files are staged in a temp folder and
 * scanned there; only a clean scan replaces `target`, from the scanned copy. With any finding `target` stays exactly as
 * it was. A replacement that fails (on Windows: a shell whose current folder is inside `target`, or a file in it held
 * open by a program) is returned as `error`, not thrown, so the caller still runs its tracked-file check, which lists
 * whatever the failed replacement changed. The staging folder is always removed.
 */
export function refreshCommittedEvidence(runDir: string, target: string, scan: (dir: string) => unknown[]): { copied: string[]; findings: unknown[]; error?: string } {
  const staging = mkdtempSync(path.join(tmpdir(), 'meta-lister-rehearsal-commit-'));
  try {
    const files = committableFiles(runDir);
    for (const rel of files) {
      const to = path.join(staging, rel);
      mkdirSync(path.dirname(to), { recursive: true });
      cpSync(path.join(runDir, rel), to);
    }
    const findings = scan(staging);
    if (findings.length > 0) return { copied: [], findings };
    try {
      rmSync(target, { recursive: true, force: true });
      for (const rel of files) {
        const to = path.join(target, rel);
        mkdirSync(path.dirname(to), { recursive: true });
        cpSync(path.join(staging, rel), to);
      }
    } catch (err) {
      return { copied: [], findings: [], error: err instanceof Error ? err.message : String(err) };
    }
    return { copied: files, findings: [] };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
