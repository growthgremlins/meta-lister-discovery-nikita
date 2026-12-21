import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve('scripts/measure-browser-memory.mjs');

describe('scripts/measure-browser-memory.mjs', () => {
  it('measures one worker-style browser and prints one JSON row', async () => {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, 'about:blank', '1', '0'], { timeout: 120_000 });
    const rows = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ url: 'about:blank', browsers: 1, measure: process.platform === 'win32' ? 'private' : 'pss' });
    expect(row['processes']).toBeGreaterThanOrEqual(1);
    expect(row['per_browser_mib']).toBeGreaterThan(0);
    expect(row['avg_launch_ms']).toBeGreaterThan(0);
    expect(row).toHaveProperty('idle_cpu_pct', null); // settleSeconds 0: no window to measure CPU over
    expect(row['host_total_mib']).toBeGreaterThan(row['host_free_mib'] as number);
  }, 120_000);

  it('rejects counts that are not whole numbers from 1 to 16', async () => {
    for (const counts of ['0', '1,x', '17']) {
      const r = await execFileAsync(process.execPath, [SCRIPT, 'about:blank', counts]).then(
        () => ({ code: 0, stderr: '' }),
        (err: { code?: number; stderr?: string }) => ({ code: err.code ?? -1, stderr: err.stderr ?? '' }),
      );
      expect(r.code, counts).toBe(2);
      expect(r.stderr, counts).toContain('Usage: node scripts/measure-browser-memory.mjs');
    }
  });

  it('is available as npm run bench:memory', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['bench:memory']).toBe('node scripts/measure-browser-memory.mjs');
  });
});
