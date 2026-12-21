import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { bashPath, findBash } from './helpers/pilot-tls.js';

const execFileAsync = promisify(execFile);
const DOCS = ['docs/ops/PILOT_CLOUD.md', 'docs/ops/DEMO_RUNBOOK.md'];

describe('pilot docs and shell scripts', () => {
  it('only name scripts that exist', () => {
    for (const doc of DOCS) {
      const refs = [...readFileSync(doc, 'utf8').matchAll(/scripts[\\/]([A-Za-z0-9._-]+\.(?:ts|mjs|sh|ps1))/g)].map((m) => m[1]!);
      expect(refs.length, doc).toBeGreaterThan(0);
      for (const ref of refs) expect(existsSync(path.join('scripts', ref)), `${doc} names scripts/${ref}`).toBe(true);
    }
  });

  it('hold no private key and no bearer token', () => {
    for (const doc of DOCS) {
      const text = readFileSync(doc, 'utf8');
      expect(text, doc).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
      expect(text, doc).not.toMatch(/Bearer [A-Za-z0-9_-]{20,}/);
    }
  });

  it('every shell script passes bash -n', async () => {
    const scripts = readdirSync('scripts').filter((name) => name.endsWith('.sh'));
    expect(scripts).toEqual(expect.arrayContaining(['pilot-ca.sh', 'pilot-vm-trust.sh']));
    for (const name of scripts) await execFileAsync(findBash(), ['-n', bashPath(path.resolve('scripts', name))]);
  });
});

// Option 1b (the cloud and testmarket in Docker on cloudhost, D20): the demo runbook and the pilot guide must name only
// commands that work there. The dev PC is on another router, so the G10 and its VM are reached only through cloudhost.
describe('pilot docs for Option 1b (cloudhost)', () => {
  const RUNBOOK = 'docs/ops/DEMO_RUNBOOK.md';
  const CLOUD = 'docs/ops/PILOT_CLOUD.md';
  const LINUX = 'ops/pilot-linux';
  const REHEARSAL = /^## Option 1 rehearsal\b.*$/m;
  const read = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const linuxScripts = () => readdirSync(LINUX).filter((name) => name.endsWith('.sh'));
  // From the top of a doc to the heading of the labeled Option 1 rehearsal (the whole doc when there is none).
  const beforeRehearsal = (text: string) => {
    const at = text.search(REHEARSAL);
    return at < 0 ? text : text.slice(0, at);
  };
  const section = (text: string, heading: RegExp) => {
    const start = text.search(heading);
    if (start < 0) return '';
    const rest = text.slice(start + 1);
    const end = rest.search(/^## /m);
    return end < 0 ? text.slice(start) : text.slice(start, start + 1 + end);
  };
  // Fenced code blocks, also those indented under a list item; each block without its indentation.
  const FENCE = /^([ \t]*)```[a-z]*\n([\s\S]*?)^\1```$/gm;
  const fencedBlocks = (text: string) =>
    [...text.matchAll(FENCE)].map((m) => m[2]!.replace(new RegExp(`^${m[1]!}`, 'gm'), ''));
  // Code as an operator would type it: fenced blocks and inline code spans, with shell comments removed.
  const code = (text: string) => {
    const blocks = fencedBlocks(text);
    const prose = text.replace(FENCE, '');
    const spans = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
    return [...blocks, ...spans].map((chunk) => chunk.replace(/(^|\s)#.*$/gm, '$1')).join('\n');
  };

  it('name only ops/pilot-linux scripts that exist, and pilot-home scripts that the repo ships or deploy.sh writes', () => {
    const shipped = linuxScripts();
    const deploy = read(path.join(LINUX, 'deploy.sh'));
    for (const doc of [CLOUD, RUNBOOK]) {
      const text = read(doc);
      const repoRefs = [...text.matchAll(/ops\/pilot-linux\/([A-Za-z0-9._-]+\.sh)/g)].map((m) => m[1]!);
      for (const ref of repoRefs) expect(existsSync(path.join(LINUX, ref)), `${doc} names ${LINUX}/${ref}`).toBe(true);
      const homeRefs = [...text.matchAll(/(?:~|\$HOME|\$P)\/meta-lister-pilot\/([A-Za-z0-9._-]+\.sh)/g)].map((m) => m[1]!);
      expect(repoRefs.length + homeRefs.length, doc).toBeGreaterThan(0);
      for (const ref of homeRefs) {
        const made = ref === 'backup.sh' && deploy.includes('cat >backup.sh');
        expect(shipped.includes(ref) || made, `${doc} names ~/meta-lister-pilot/${ref}`).toBe(true);
      }
    }
  });

  it('use only demo commands that scripts/pilot-demo.ts has', () => {
    const source = read('scripts/pilot-demo.ts');
    const usage = /const USAGE = `([^`]*)`/.exec(source)?.[1] ?? '';
    const commands = new Set(usage.split('\n').slice(1).map((line) => line.trim().split(/\s+/)[0]!).filter(Boolean));
    expect([...commands]).toEqual(expect.arrayContaining(['status', 'vehicle', 'publish', 'evidence']));
    const used = [...code(read(RUNBOOK)).matchAll(/(?<![\w./~-])demo[ \t]+([a-z][\w-]*)/g)].map((m) => m[1]!);
    for (const command of used) expect(commands.has(command), `DEMO_RUNBOOK uses "demo ${command}"`).toBe(true);
    const core = ['status', 'vehicle', 'publish', 'update', 'buyer', 'sync', 'leads', 'retire', 'unknown', 'reconcile', 'evidence'];
    expect(new Set(used)).toEqual(new Set([...used, ...core]));
  });

  it('reach the G10 and its VM only through cloudhost', () => {
    const jumps = (text: string) => [...text.matchAll(/-J\s+(\S+)/g)].map((m) => m[1]!);
    const runbook = jumps(read(RUNBOOK));
    const option1b = jumps(section(read(CLOUD), /^## Option 1b\b/m));
    expect(runbook.length).toBeGreaterThanOrEqual(2);
    expect(option1b.length).toBeGreaterThanOrEqual(1);
    for (const jump of [...runbook, ...option1b]) expect(jump, `-J ${jump}`).toMatch(/^[a-z_][\w.-]*@cloudhost(,|$)/);
    // The VM sits behind the G10, so a jump to it needs both hops.
    for (const m of read(RUNBOOK).matchAll(/-J\s+(\S+)\s+\S*192\.168\.122\.10/g)) expect(m[1], m[0]).toMatch(/@cloudhost,[^,\s]+@192\.168\.50\.192$/);
  });

  it('DEMO_RUNBOOK keeps the Option 1 tools in its labeled rehearsal section only', () => {
    const text = read(RUNBOOK);
    expect(text).toMatch(REHEARSAL);
    expect(text).not.toMatch(/no Option 1b version/i);
    const main = beforeRehearsal(text);
    for (const leftover of ['$PilotPaths', 'pilot-env.ps1', 'pilot-backup.ps1', '$G10']) expect(main, leftover).not.toContain(leftover);
  });

  it('every command block before the rehearsal says where it runs', () => {
    const blocks = fencedBlocks(beforeRehearsal(read(RUNBOOK)));
    expect(blocks.length).toBeGreaterThanOrEqual(10);
    for (const block of blocks) expect(block.split('\n')[0], block).toMatch(/^# On (cloudhost|the VM|the dev PC)\b/);
  });

  it('the [meta-lister] lines the docs show are lines the scripts print', () => {
    const scripts = linuxScripts().map((name) => read(path.join(LINUX, name))).join('\n');
    let checked = 0;
    for (const doc of [CLOUD, RUNBOOK]) {
      for (const m of read(doc).matchAll(/`\[meta-lister\] ([^`]+)`/g)) {
        // The fixed start of the line, up to the first placeholder or path.
        const fixed = m[1]!.split(/[<{/~$]/)[0]!;
        if (fixed.length < 6) continue;
        checked++;
        expect(scripts, `${doc} shows "[meta-lister] ${m[1]}"`).toContain(fixed);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(6);
  });

  it('PILOT_CLOUD.md gives Option 1b its tools, the deploy.sh warning and where its secrets live', () => {
    const text = read(CLOUD);
    const option1b = section(text, /^## Option 1b\b/m);
    for (const name of ['demo.sh', 'scan.sh', 'restore.sh']) expect(option1b, name).toContain(`ops/pilot-linux/${name}`);
    for (const needed of ['restore.sh --real', 'restore drill passed', 'no secrets found in', 'Cloud       ok', '/healthz']) {
      expect(option1b, needed).toContain(needed);
    }
    expect(option1b).toMatch(/never re-run `?deploy\.sh`?/i);
    expect(option1b).toMatch(/testmarket/);
    // The table itself, not only the text around it, says where the Option 1b passwords live.
    const table = section(text, /^## What is secret\b/m).split('\n').filter((line) => line.startsWith('|'));
    expect(table.find((line) => line.includes('Option 1b')), 'What is secret table').toMatch(/secrets\.env.*mode 600/);
    const banner = text.slice(0, text.indexOf('\n## '));
    expect(banner).not.toMatch(/there is no restore drill/i);
    expect(banner).toMatch(/restore\.sh/);
  });
});
