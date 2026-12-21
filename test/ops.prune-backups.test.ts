import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * ops/pilot-linux/prune-backups.sh: the retention of the cloudhost cloud backups (issue #314), run by backup.sh after
 * each new backup. Runs the real script with bash on temp folders; NOW pins the clock and TZ=UTC the reading of the
 * folder names, so the result does not depend on this machine's clock or time zone. No cloudhost, no Docker.
 */

const root = process.cwd();
const script = path.join(root, 'ops', 'pilot-linux', 'prune-backups.sh');
const DAY = 86_400;
const NOW = Date.UTC(2026, 11, 5, 18, 30, 0) / 1000; // 2026-12-05 18:30:00 UTC

/** Git Bash on Windows (never the WSL bash.exe stub), plain bash elsewhere. META_LISTER_BASH overrides both. */
function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

function run(args: string[], now = NOW) {
  const r = spawnSync(bashPath(), [script, ...args], {
    cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NOW: String(now), TZ: 'UTC' },
  });
  const spawn = r.error ? `\n[spawn] ${r.error.message}` : r.signal ? `\n[spawn] killed by ${r.signal}` : '';
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${spawn}` };
}

const temps: string[] = [];
afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

/** A backups folder with one sub-folder (holding one file) per name, each with the given age in days (mtime). */
function backups(entries: Record<string, number>): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'prune-backups-')), 'backups');
  temps.push(path.dirname(dir));
  mkdirSync(dir);
  for (const [name, ageDays] of Object.entries(entries)) {
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, 'PG_VERSION'), '17\n');
    const t = NOW - ageDays * DAY;
    utimesSync(path.join(dir, name), t, t);
  }
  return dir;
}

/** The folder name backup.sh writes (date +%Y%m%d-%H%M%S), read in UTC. */
function nameOf(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** The 6-hourly backup of 2026-12-<day> at <hour>:00:01 UTC (cron starts it on the hour; the name has the second). */
function sixHourly(day: number, hour: number): string {
  return nameOf(new Date(Date.UTC(2026, 11, day, hour, 0, 1)));
}

/** Every 6-hourly backup from 2026-11-28 00:00 to 2026-12-05 18:00 UTC (32 folders), each aged by its name. */
function weekOfSixHourly(): Record<string, number> {
  const out: Record<string, number> = {};
  for (let t = Date.UTC(2026, 10, 28, 0, 0, 1) / 1000; t <= NOW; t += 6 * 3600) out[nameOf(new Date(t * 1000))] = (NOW - t) / DAY;
  return out;
}

describe('prune-backups.sh (cloudhost backup retention, #314)', () => {
  it('keeps the last 24 hours of 6-hourly backups and the midnight one of the 3 days before; removes the rest', () => {
    const dir = backups(weekOfSixHourly());
    const r = run([dir]);
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([
      '20261202-000001', '20261203-000001', '20261204-000001',
      '20261205-000001', '20261205-060001', '20261205-120001', '20261205-180001',
    ]);
    // One line per folder removed, with the reason.
    expect(r.stdout).toContain('removed 20261204-180001 (6-hourly, 24 h old)');
    expect(r.stdout).toContain('removed 20261201-000001 (6-hourly, 114 h old)');
    expect(r.stdout.trim().split('\n')).toHaveLength(32 - 7);
  });

  it('leaves pre-upgrade, pre-vacuum and other folders alone until they are more than 7 whole days old, and never touches files', () => {
    const dir = backups({
      'pre-upgrade-20261204-233415-2a5eb15-to-a1e29d4': 0.8,
      'pre-upgrade-20261129-185204-36c7c63-to-9bace62': 7.9, // 7 whole days: kept (find -mtime +7 semantics)
      'pre-upgrade-20261126-120000-aaaaaaa-to-bbbbbbb': 8.2, // 8 whole days: removed
      'pre-vacuum-20261203-194322': 2,
      'pre-compact-20261127-010000': 9,
      [sixHourly(5, 18)]: 0.02,
    });
    writeFileSync(path.join(dir, 'README'), 'not a backup');
    utimesSync(path.join(dir, 'README'), NOW - 30 * DAY, NOW - 30 * DAY);
    const r = run([dir]);
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([
      '20261205-180001', 'README',
      'pre-upgrade-20261129-185204-36c7c63-to-9bace62', 'pre-upgrade-20261204-233415-2a5eb15-to-a1e29d4',
      'pre-vacuum-20261203-194322',
    ]);
    expect(r.stdout).toContain('removed pre-upgrade-20261126-120000-aaaaaaa-to-bbbbbbb (older than 7 days)');
    expect(r.stdout).toContain('removed pre-compact-20261127-010000 (older than 7 days)');
  });

  it('always keeps the 4 newest 6-hourly backups, however old (a stopped cron never empties the folder)', () => {
    const later = NOW + 10 * DAY; // the same week of backups, read 10 days later
    const dir = backups(weekOfSixHourly());
    const r = run([dir], later);
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['20261205-000001', '20261205-060001', '20261205-120001', '20261205-180001']);
  });

  it('--dry-run removes nothing and says what it would remove', () => {
    const entries = weekOfSixHourly();
    const dir = backups(entries);
    const r = run(['--dry-run', dir]);
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(dir)).toHaveLength(Object.keys(entries).length);
    expect(r.stdout).toContain('would remove 20261204-180001 (6-hourly, 24 h old)');
    expect(r.stdout).not.toContain('removed ');
  });

  it('refuses a folder that does not exist (exit 2) and removes nothing', () => {
    const r = run([path.join(tmpdir(), 'no-such-backups-folder-314')]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('no such folder');
  });
});
