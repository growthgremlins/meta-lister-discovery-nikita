import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isSafeId } from '../src/shared/ids.js';

// The scripts are plain .mjs (no type declarations), so they are loaded through a computed URL.
const load = (rel: string) => import(pathToFileURL(path.resolve('scripts', rel)).href) as Promise<any>;

const ACCOUNTS = [1, 2];

/** A complete run as the measure script prints it, with the given overall threshold result. */
function sample(result: 'PASS' | 'FAIL' = 'PASS'): string[] {
  const rec = (test: string, actual: Record<string, unknown> = {}) => JSON.stringify({ test, threshold: 'x', actual, result });
  const lines = [JSON.stringify({ test: 'meta', host: 'linux' }), rec('T1 Xvfb ready')];
  for (const n of ACCOUNTS) {
    lines.push(rec(`T3 idle PSS per account (n=${n})`), rec(`T5 idle CPU per account (n=${n})`));
    if (n === 2) lines.push(rec('T4 two accounts total'));
    lines.push(rec(`T6 display recovery (n=${n})`, { seconds: 1.2 }), rec(`T7 clean teardown (n=${n})`, { left: 0 }));
  }
  lines.push(JSON.stringify({ test: 'INFO 3-4 accounts', result: 'INFO' }), rec('T2 headed browser ready'), rec('ADR-03 topology comparison'));
  lines.push(JSON.stringify({ test: 'cgroup', available: false }), JSON.stringify({ test: 'summary', overall: result }));
  return lines;
}

describe('measure script account ids', () => {
  it('every generated id passes isSafeId (the guard BrowserSupervisor applies)', async () => {
    const { measureAccountId, measureAccountIds } = await load('lib/measure-ids.mjs');
    const ids: string[] = measureAccountIds(4);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(isSafeId(id), id).toBe(true);
    expect(measureAccountId(1)).toBe(ids[0]);
    expect(isSafeId('acc1')).toBe(false); // the id that failed on the G10 in window W2f
  });
});

describe('measure smoke checker', () => {
  it('accepts a complete run, even when every threshold result is FAIL', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    expect(checkMeasureSmoke(sample('PASS').join('\n') + '\n', ACCOUNTS).ok).toBe(true);
    const res = checkMeasureSmoke(sample('FAIL').join('\n') + '\n\n', ACCOUNTS);
    expect(res.problems).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it('fails on an error record', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const lines = [...sample(), JSON.stringify({ test: 'error', message: 'refusing unsafe account id for a profile path: acc1' })];
    const res = checkMeasureSmoke(lines.join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('error record');
  });

  it('fails on the W2f output shape (T1, error, summary only)', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const lines = [
      JSON.stringify({ test: 'meta' }),
      JSON.stringify({ test: 'T1 Xvfb ready', result: 'PASS' }),
      JSON.stringify({ test: 'error', message: 'refusing unsafe account id for a profile path: acc1' }),
      JSON.stringify({ test: 'summary', overall: 'FAIL' }),
    ];
    expect(checkMeasureSmoke(lines.join('\n'), ACCOUNTS).ok).toBe(false);
  });

  it('fails on a missing T3 record', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const lines = sample().filter((l) => !l.includes('T3 idle PSS per account (n=2)'));
    const res = checkMeasureSmoke(lines.join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('T3 idle PSS per account (n=2)');
  });

  it('fails on a missing summary', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const lines = sample().filter((l) => !l.includes('"summary"'));
    const res = checkMeasureSmoke(lines.join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('summary record is missing');
  });

  it('fails on a missing meta record', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const lines = sample().filter((l) => !l.includes('"meta"'));
    expect(checkMeasureSmoke(lines.join('\n'), ACCOUNTS).ok).toBe(false);
  });

  it('fails on a line that is not JSON', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const lines = [...sample(), 'load error: net::ERR_FAILED'];
    const res = checkMeasureSmoke(lines.join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('not a JSON object');
  });

  it('fails on a page-load error record', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const err = { test: 'error', message: 'page load failed (openAll acc_m1): net::ERR_CONNECTION_REFUSED' };
    const res = checkMeasureSmoke([...sample(), JSON.stringify(err)].join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('page load failed');
  });

  it('fails on a renderer crash record', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const err = { test: 'error', message: 'renderer crashed (shared 1): renderer crashed' };
    const res = checkMeasureSmoke([...sample(), JSON.stringify(err)].join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('renderer crashed');
  });

  it('fails when T6 did not recover (seconds is null)', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const t6 = JSON.stringify({ test: 'T6 display recovery (n=2)', threshold: 'x', actual: { seconds: null }, result: 'FAIL' });
    const lines = sample().map((l) => (l.includes('T6 display recovery (n=2)') ? t6 : l));
    const res = checkMeasureSmoke(lines.join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('T6 display recovery (n=2)');
  });

  it('fails when T7 left processes behind', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const t7 = JSON.stringify({ test: 'T7 clean teardown (n=1)', threshold: 'x', actual: { left: 3 }, result: 'FAIL' });
    const lines = sample().map((l) => (l.includes('T7 clean teardown (n=1)') ? t7 : l));
    const res = checkMeasureSmoke(lines.join('\n'), ACCOUNTS);
    expect(res.ok).toBe(false);
    expect(res.problems.join('\n')).toContain('left=3');
  });

  it('fails when T7 has no left count', async () => {
    const { checkMeasureSmoke } = await load('lib/measure-smoke.mjs');
    const t7 = JSON.stringify({ test: 'T7 clean teardown (n=2)', threshold: 'x', actual: {}, result: 'PASS' });
    const lines = sample().map((l) => (l.includes('T7 clean teardown (n=2)') ? t7 : l));
    expect(checkMeasureSmoke(lines.join('\n'), ACCOUNTS).ok).toBe(false);
  });
});

describe('measure smoke checker CLI (the CI step)', () => {
  const cli = path.resolve('scripts', 'check-measure-smoke.mjs');
  const run = (entry: string, file: string) =>
    spawnSync(process.execPath, [entry, file, '--accounts', '1,2'], { encoding: 'utf8', timeout: 30_000 });
  const withFiles = (fn: (dir: string, good: string, bad: string) => void) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'measure-smoke-cli-'));
    try {
      const good = path.join(dir, 'good.jsonl');
      const bad = path.join(dir, 'bad.jsonl');
      writeFileSync(good, sample().join('\n') + '\n');
      writeFileSync(bad, [...sample(), JSON.stringify({ test: 'error', message: 'page load failed (openAll acc_m1): x' })].join('\n') + '\n');
      fn(dir, good, bad);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('exits 0 with the OK line on a complete run and 1 on an error record', () => {
    withFiles((_dir, good, bad) => {
      const ok = run(cli, good);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('measure smoke OK');
      const failed = run(cli, bad);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('error record');
    });
  });

  it('exits 2 without arguments', () => {
    const res = spawnSync(process.execPath, [cli], { encoding: 'utf8', timeout: 30_000 });
    expect(res.status).toBe(2);
  });

  it('still checks when it is not the entry module (no silent exit 0)', () => {
    withFiles((dir, good, bad) => {
      const wrapper = path.join(dir, 'wrapper.mjs');
      writeFileSync(wrapper, `await import(${JSON.stringify(pathToFileURL(cli).href)});\n`);
      expect(run(wrapper, bad).status).toBe(1);
      const ok = run(wrapper, good);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('measure smoke OK');
    });
  });
});

describe('measure script page-loss watch', () => {
  function fakePage() {
    const context = new EventEmitter();
    const page = Object.assign(new EventEmitter(), { context: () => context });
    return { page, context };
  }

  it('reports a renderer crash, a page close and a browser (context) close', async () => {
    const { watchPageLoss } = await load('lib/measure-watch.mjs');
    for (const [fire, reason] of [
      [(p: any) => p.page.emit('crash'), 'renderer crashed'],
      [(p: any) => p.page.emit('close'), 'page closed'],
      [(p: any) => p.context.emit('close'), 'browser closed'],
    ] as const) {
      const p = fakePage();
      const seen: string[] = [];
      watchPageLoss(p.page, (r: string) => seen.push(r));
      fire(p);
      expect(seen).toEqual([reason]);
    }
  });

  it('reports at most once when the context and the page both close', async () => {
    const { watchPageLoss } = await load('lib/measure-watch.mjs');
    const p = fakePage();
    const seen: string[] = [];
    watchPageLoss(p.page, (r: string) => seen.push(r));
    p.context.emit('close');
    p.page.emit('close');
    expect(seen).toEqual(['browser closed']);
  });

  it('reports nothing after stop (a deliberate kill or teardown) and removes its listeners', async () => {
    const { watchPageLoss } = await load('lib/measure-watch.mjs');
    const p = fakePage();
    const seen: string[] = [];
    const stop = watchPageLoss(p.page, (r: string) => seen.push(r));
    stop();
    p.page.emit('crash');
    p.page.emit('close');
    p.context.emit('close');
    expect(seen).toEqual([]);
    expect(p.page.listenerCount('crash') + p.page.listenerCount('close') + p.context.listenerCount('close')).toBe(0);
  });
});

describe('measure script load and crash reporting (source guard; the script exits at import off Linux)', () => {
  const src = () => import('node:fs').then((fs) => fs.readFileSync(path.resolve('scripts', 'measure-headed-browser.mjs'), 'utf8'));

  it('loads every page through one helper that reports failures on stdout', async () => {
    const s = await src();
    expect(s.match(/\.goto\(/g) ?? []).toHaveLength(1);
    expect(s).not.toMatch(/\.goto\([^;]*\.catch\(/);
    expect(s).not.toContain('load error:');
    expect(s).toMatch(/function loadFailed\([^)]*\)\s*\{[^}]*failed = true;[^}]*line\(\{ test: 'error'/);
  });

  it('watches for renderer crashes at every load site', async () => {
    const s = await src();
    const body = (name: string) => {
      const i = s.indexOf(`async function ${name}(`);
      expect(i, name).toBeGreaterThan(-1);
      return s.slice(i, s.indexOf('\n}\n', i));
    };
    for (const name of ['openAll', 'sharedRun']) {
      expect(body(name), name).toContain('watchCrash(');
      expect(body(name), name).toContain('await load(');
    }
    expect(body('perAccountRun')).toMatch(/T6 relaunch/);
  });

  it('watchCrash reports every page loss through watchPageLoss, not the crash event alone', async () => {
    const s = await src();
    const i = s.indexOf('function watchCrash(');
    expect(i).toBeGreaterThan(-1);
    expect(s.slice(i, s.indexOf('\n}\n', i))).toContain('watchPageLoss(page');
  });
});
