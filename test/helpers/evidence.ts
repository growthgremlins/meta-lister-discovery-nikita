import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { release, type } from 'node:os';
import path from 'node:path';

export interface GateResult {
  id: string;
  title: string;
  passed: boolean;
  details: unknown;
}

/** Evidence log for one test run: events.jsonl (every step) plus summary.md (gate by gate). */
export class Evidence {
  readonly runId: string;
  readonly dir: string;
  private readonly gates: GateResult[] = [];
  private readonly started = new Date();

  constructor(name: string) {
    this.runId = `${this.started.toISOString().replace(/[:.]/g, '-')}-${name}`;
    this.dir = path.resolve('evidence', 'runs', this.runId);
    mkdirSync(this.dir, { recursive: true });
  }

  record(step: string, data: unknown = {}): void {
    appendFileSync(path.join(this.dir, 'events.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), step, data })}\n`);
  }

  gate(id: string, title: string, passed: boolean, details: unknown = {}): void {
    this.gates.push({ id, title, passed, details });
    this.record(`gate.${id}`, { title, passed, details });
  }

  writeSummary(extra: string[] = []): string {
    const git = (cmd: string) => {
      try {
        return execSync(cmd, { encoding: 'utf8' }).trim();
      } catch {
        return 'unknown';
      }
    };
    const dirty = git('git status --porcelain') ? ' (uncommitted changes present)' : '';
    const lines = [
      `# Evidence run ${this.runId}`,
      '',
      `- Started: ${this.started.toISOString()}  Finished: ${new Date().toISOString()}`,
      `- Commit: ${git('git rev-parse --short HEAD')}${dirty} on branch ${git('git branch --show-current')}`,
      `- Machine: ${type()} ${release()}, Node ${process.version}`,
      '- External system: **testmarket (owned test app)**. These results say nothing about Facebook Marketplace.',
      '',
      '| Gate | Check | Result |',
      '|---|---|---|',
      ...this.gates.map((g) => `| ${g.id} | ${g.title} | ${g.passed ? 'PASS' : 'FAIL'} |`),
      '',
      ...extra,
      '',
      'Every step with timestamps and ids is in `events.jsonl`. Worker logs are in `worker*.log`.',
    ];
    const file = path.join(this.dir, 'summary.md');
    writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
  }
}
