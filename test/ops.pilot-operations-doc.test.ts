import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The pilot operations package (task doc-2-pilot-ops-package) is a checklist that points to other files. Everything it
// names must exist in the repo: a renamed script, page or runbook fails this test instead of misleading an operator.

const root = process.cwd();
const DOC = 'docs/ops/PILOT_OPERATIONS.md';
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
const exists = (p: string) => existsSync(path.join(root, p));
const text = exists(DOC) ? read(DOC) : '';

const SECTIONS = [
  'Installation',
  'Daily operation',
  'Support',
  'Dealership readiness',
  'Owner decisions still open',
  'Readiness',
];

const RUNBOOKS = [
  'PILOT_RELEASE.md',
  'PILOT_CLOUD.md',
  'CLOUD_SETTINGS.md',
  'DEALERSHIP_ONBOARDING.md',
  'GHL_PILOT.md',
  'PILOT_REHEARSAL.md',
  'G10_NETWORK.md',
  'PROFILE_LOCKS.md',
  'RESCUE.md',
];

/** The dashboard's registered GET pages, as regular expressions (`:id` matches one path segment). */
function dashboardPages(): RegExp[] {
  const dir = 'src/cloud/dashboard';
  const routes = new Set<string>();
  for (const file of readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.ts'))) {
    for (const m of read(`${dir}/${file}`).matchAll(/(?:kit\.page|router\.get)\('(\/admin[^']*)'/g)) routes.add(m[1]!);
  }
  return [...routes].map((r) => new RegExp(`^${r.replace(/:[A-Za-z]+/g, '[^/]+')}$`));
}

/** `/admin/...` paths written in the package, with `<placeholders>` turned into one segment and any query cut off. */
function pagePaths(): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/`(\/admin(?:\/[A-Za-z0-9_<>.-]+)*)(?:\?[^`]*)?`/g)) found.add(m[1]!.replace(/<[^>]+>/g, 'x'));
  return [...found];
}

function adminCommands(): Set<string> {
  const usage = read('ops/tools/meta-lister-admin.mjs').match(/const USAGE = `([\s\S]*?)`;/)![1]!;
  return new Set([...usage.matchAll(/^ {2}([a-z][a-z-]+)\b/gm)].map((m) => m[1]!));
}

/**
 * What makes a line of an open owner decision read as an answer: a number, a time or period (a duration, a window, a
 * response time, opening hours) or a price, in digits or in words. The row number, the decision ids (O04) and
 * decision 6's own name ("support responsibilities and hours") are not answers.
 */
function answersIn(line: string): string[] {
  const asked = line
    .replace(/^\| \d+ \|/, '|')
    .replace(/\bO\d{2}\b/g, '')
    .replace(/responsibilities and hours/gi, '');
  const kinds: [string, RegExp][] = [
    ['a number', /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety|hundred|thousand|dozen|half|twice)\b/i],
    ['a time or a period', /\b(?:seconds?|minutes?|hours?|days?|nights?|weeks?|months?|years?|weekdays?|weekends?|hourly|daily|weekly|monthly|yearly|annual(?:ly)?|overnight|noon|midnight|immediately|at once|asap|around the clock|(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?)\b/i],
    ['a price', /%|\b(?:percent|free|discount(?:ed)?|no (?:charge|cost)|(?:full|partial|no) refunds?|per (?:lead|vehicle|car|booking|appointment|account|salesperson|dealership|month|week|year))\b/i],
  ];
  return kinds.filter(([, re]) => re.test(asked)).map(([kind]) => kind);
}

describe('pilot operations package (docs/ops/PILOT_OPERATIONS.md)', () => {
  it('exists and stays a concise checklist', () => {
    expect(exists(DOC), `${DOC} exists`).toBe(true);
    expect(text.split('\n').length).toBeLessThanOrEqual(620);
    expect(text).toMatch(/- \[ \] /);
  });

  it('has the five sections and the readiness table, numbered and in order', () => {
    const headings = [...text.matchAll(/^## (\d+)\. (.+)$/gm)];
    expect(headings.map((m) => Number(m[1]))).toEqual(SECTIONS.map((_, i) => i + 1));
    expect(headings.map((m) => m[2])).toEqual(SECTIONS);
  });

  it('links every detailed runbook instead of repeating it, and every runbook exists', () => {
    for (const doc of RUNBOOKS) {
      expect(exists(`docs/ops/${doc}`), `docs/ops/${doc} exists`).toBe(true);
      expect(text, `links ${doc}`).toContain(`](${doc}`);
    }
  });

  it('every repo file it names exists', () => {
    const files = new Set<string>();
    for (const m of text.matchAll(/\b((?:ops|scripts|docs|src|test|00_COMMAND_CENTER)\/[A-Za-z0-9_./@*-]+\.(?:sh|mjs|ts|md|ps1|json|service|socket))\b/g)) {
      files.add(m[1]!);
    }
    for (const m of text.matchAll(/\]\(([A-Z0-9_]+\.md)(?:#[^)]*)?\)/g)) files.add(`docs/ops/${m[1]}`);
    expect(files.size).toBeGreaterThan(20);
    for (const file of files) expect(exists(file), `${DOC} names ${file}`).toBe(true);
  });

  it('every pilot-linux, host and VM script it names by its short name exists', () => {
    const short = new Set([...text.matchAll(/`(?:bash |sudo bash )?(?:[~$A-Za-z0-9_./-]*\/)?([a-z][a-z-]+\.sh)\b/g)].map((m) => m[1]!));
    expect(short.size).toBeGreaterThan(5);
    const scriptDirs = ['ops/pilot-linux', 'ops/host', 'ops/vm', 'ops/release', 'ops/testing', 'scripts'];
    // backup.sh is written onto cloudhost by ops/pilot-linux/deploy.sh; it is not a file in the repo.
    const generated = new Set(['backup.sh']);
    for (const name of short) {
      if (generated.has(name)) {
        expect(read('ops/pilot-linux/deploy.sh')).toContain(`>${name} <<`);
        continue;
      }
      expect(scriptDirs.some((d) => exists(`${d}/${name}`)), `${DOC} names ${name}`).toBe(true);
    }
  });

  it('every npm script and every admin CLI command it names exists', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const npm = [...text.matchAll(/npm run ([a-z][a-z:-]*)/g)].map((m) => m[1]!);
    expect(npm.length).toBeGreaterThan(0);
    for (const s of npm) expect(pkg.scripts[s], `npm run ${s}`).toBeDefined();
    const commands = adminCommands();
    const used = [...text.matchAll(/`(?:admin|admin\.sh|bash \S*admin\.sh) ([a-z][a-z-]+)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(5);
    for (const c of used) expect(commands, `admin command ${c}`).toContain(c);
  });

  it('every dashboard page it names is a registered page', () => {
    const pages = dashboardPages();
    const paths = pagePaths();
    expect(paths).toContain('/admin/health');
    expect(paths.length).toBeGreaterThan(10);
    for (const p of paths) expect(pages.some((re) => re.test(p)), `dashboard page ${p}`).toBe(true);
  });

  it('every health signal it explains is one the health report raises', () => {
    const health = read('src/cloud/services/health.ts');
    const codes = new Set([...health.matchAll(/code: '([A-Z_]+)'/g)].map((m) => m[1]!));
    const named = [...text.matchAll(/`([A-Z]+(?:_[A-Z]+)+)`/g)].map((m) => m[1]!).filter((c) => /^(DEVICE|WORKER|ACCOUNT|BROWSER|SESSION|SOURCE|LISTING|JOB|DEALERSHIP|PLATFORM|GHL)_/.test(c));
    expect(named.length).toBeGreaterThan(10);
    for (const c of named.filter((n) => !['GHL_OPS_UNKNOWN', 'GHL_OPS_DIVERGED'].includes(n))) {
      expect(codes, `health code ${c}`).toContain(c);
    }
  });

  it('lists the open owner decisions as OPEN and answers none of them', () => {
    const section = text.split(/^## 5\. /m)[1]!.split(/^## 6\. /m)[0]!;
    for (const topic of [/qualified[- ]lead/i, /dedupe window/i, /refund|dispute/i, /paid pilot/i, /buyer messages/i, /support responsibilit/i]) {
      expect(section, String(topic)).toMatch(topic);
    }
    const rows = section.split('\n').filter((l) => /^\| \d+ /.test(l));
    expect(rows.length).toBe(6);
    // Each row is "| # | Decision | Status |", and the status is OPEN with nothing added to it.
    for (const row of rows) {
      expect(row.split('|').map((c) => c.trim()), row).toEqual(['', expect.stringMatching(/^\d$/), expect.any(String), 'OPEN', '']);
    }
    // An open decision stays a question: no line of the section gains a number, a duration, a window, a response time
    // or a price while its row still says OPEN.
    for (const line of section.split('\n')) expect(answersIn(line), line).toEqual([]);
    // No commercial terms invented anywhere: no prices or fees.
    expect(text).not.toMatch(/[$€£]\s?\d|\bUSD\b|\d+\s?(?:dollars|euros)|per lead\s+\d/i);
  });

  it('catches an invented answer in an open decision, in digits or in words', () => {
    for (const invented of [
      '| 2 | The billable-lead dedupe window: 30 days (O04) | OPEN |',
      '| 2 | The billable-lead dedupe window: thirty days (O04) | OPEN |',
      '| 6 | Support responsibilities and hours: support 9-5, 4-hour response | OPEN |',
      '| 6 | Support responsibilities and hours: weekdays, same-day reply | OPEN |',
      '| 6 | Support responsibilities and hours: business hours, Monday to Friday | OPEN |',
      '| 4 | The paid pilot terms: free for the first month | OPEN |',
      '| 3 | The refund and dispute policy: full refund within a week (O04) | OPEN |',
      '| 1 | The qualified-lead definition: a buyer who replies twice (O04) | OPEN |',
    ]) {
      expect(answersIn(invented), invented).not.toEqual([]);
    }
  });

  it('leaves the incident escalation list blank for the owner (support hours are owner decision 6)', () => {
    const list = text.split(/^### 3\.6 /m)[1]!.split(/^## /m)[0]!;
    const rows = list.split('\n').filter((l) => /^\| /.test(l) && !/^\| Role \|/.test(l));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) expect(row.split('|').slice(2, -1).map((c) => c.trim()), row).toEqual(['', '', '']);
  });

  it('the readiness table gives every item evidence or says NOT RUN or OPEN', () => {
    const section = text.split(/^## 6\. /m)[1]!;
    for (const level of ['TESTMARKET-ready', 'G10-deployment-ready', 'Real-dealership-pilot-ready']) {
      expect(section, level).toContain(level);
    }
    const rows = section.split('\n').filter((l) => /^\| (TESTMARKET|G10|Real dealership)/.test(l));
    expect(rows.length).toBeGreaterThanOrEqual(15);
    for (const row of rows) {
      const cells = row.split('|').map((c) => c.trim());
      const [status, evidence] = [cells[3]!, cells[4]!];
      expect(status, row).toMatch(/^(PASS \((?:TESTMARKET|SIMULATED|STUB|REHEARSAL|LIVE)[^)]*\)|NOT RUN|OPEN|PENDING[A-Z ]*)$/);
      expect(evidence.length, row).toBeGreaterThan(3);
      if (status.startsWith('PASS')) expect(evidence, row).toMatch(/`[^`]+`/);
    }
    // A G10 or real-dealership item is never claimed by a stub, simulated or rehearsal result.
    for (const row of rows.filter((r) => /^\| (G10|Real dealership)/.test(r))) {
      expect(row, row).not.toMatch(/PASS \((?:STUB|SIMULATED|REHEARSAL|TESTMARKET)/);
    }
  });

  it('uses the program result labels: LIVE is the real G10, cloudhost or GHL, and a real-host result is LIVE', () => {
    const intro = text.split(/^## 1\. /m)[0]!.replace(/\s+/g, ' ');
    expect(intro).toMatch(/REHEARSAL \(a GitHub runner or the dev PC, real services\)/);
    expect(intro).toMatch(/LIVE \(the real G10, cloudhost or GHL\)/);
    const rows = text.split(/^## 6\. /m)[1]!.split('\n').filter((l) => /^\| (TESTMARKET|G10|Real dealership)/.test(l));
    const onRealHost = rows.filter((row) => {
      const [, , item, status] = row.split('|').map((c) => c.trim());
      // "not the G10" names a stand-in for the G10 (a CI runner VM), not the G10 itself.
      return status!.startsWith('PASS') && /cloudhost|\bG10\b/.test(`${item} ${status}`.replace(/not the G10/g, ''));
    });
    expect(onRealHost.length).toBeGreaterThan(0);
    for (const row of onRealHost) expect(row.split('|')[3]!.trim(), row).toMatch(/^PASS \(LIVE, /);
  });

  it('says what to do on the cloud now on cloudhost wherever it names an admin command that cloud lacks', () => {
    // PILOT_RELEASE.md, "The admin tool on cloudhost", lists the commands of the cloud now on cloudhost (6f6b6ea).
    const release = read('docs/ops/PILOT_RELEASE.md');
    const list = release.match(/On the old cloud \(`meta-lister-pilot:6f6b6ea`\) the tool has only ([\s\S]*?)\.\r?\n/)![1]!;
    const old = new Set([...list.matchAll(/`([a-z][a-z-]+)`/g)].map((m) => m[1]!));
    expect(old).toContain('revoke-device');
    expect(old).not.toContain('disable-account');
    const intro = text.split(/^## 1\. /m)[0]!;
    expect(intro, 'the intro points to the fallback').toContain('](PILOT_RELEASE.md');
    const missing = new Set<string>();
    for (const sub of text.split(/^(?=### )/m).slice(1)) {
      const lacks = [...sub.matchAll(/`admin ([a-z][a-z-]+)/g)].map((m) => m[1]!).filter((c) => !old.has(c));
      for (const c of lacks) missing.add(c);
      // GHL is new as a whole: the old cloud has none of it, and the intro says so once.
      const heading = sub.split('\n')[0]!;
      if (lacks.some((c) => !c.startsWith('ghl-'))) expect(sub, `${heading} gives the 6f6b6ea fallback`).toMatch(/6f6b6ea/);
    }
    expect(missing).toContain('disable-account');
    for (const c of missing) {
      if (c.startsWith('ghl-')) expect(intro, 'the intro says the old cloud has no GHL').toMatch(/no GHL/);
      else expect(intro, `the intro names ${c}`).toContain(`\`admin ${c}\``);
    }
    // A salesperson who leaves and a lost box are urgent: both say what works on 6f6b6ea today.
    for (const n of ['3.4', '3.5']) {
      const sub = text.split(new RegExp(`^### ${n.replace('.', '\\.')} `, 'm'))[1]!.split(/^##/m)[0]!;
      expect(sub, `${n} names a command the old cloud has`).toContain('`admin revoke-device`');
      expect(sub, `${n} names the old cloud`).toMatch(/6f6b6ea/);
    }
  });

  it('keeps the testmarket boundary and never tells anyone to expose the browser or open the network', () => {
    expect(text).toMatch(/testmarket only/i);
    expect(text).toMatch(/O01/);
    expect(text).toMatch(/O02/);
    expect(text).not.toMatch(/remote-debugging|port[ -]?forward|DNAT|PREROUTING/i);
  });
});
