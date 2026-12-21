// Refreshes test/setup/test-durations.json, the seconds per test file that CI's shard split uses
// (test/setup/duration-shard.ts). It reads the logs of finished CI runs with `gh run view <id> --log` and takes, for each
// file, the longest time any job of those runs reported for it. Files not seen keep their old value.
// Usage: node scripts/ci/test-durations.mjs <run-id> [<run-id> ...]
// Only balance depends on this file: a stale or missing entry never drops a test file from a run.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = new URL('../../test/setup/test-durations.json', import.meta.url);
const runs = process.argv.slice(2);
if (runs.length === 0 || runs.some((id) => !/^\d+$/.test(id))) {
  process.stderr.write('Usage: node scripts/ci/test-durations.mjs <run-id> [<run-id> ...]\n');
  process.exit(2);
}

// vitest's file line, e.g. " ✓ test/cloud.jobs.test.ts (14 tests) 1028ms"; colour codes come either as the escape byte
// or as the literal text ^[[32m (docs/ops/CI.md).
const FILE_LINE = /^ [✓×❯↓] (test\/\S+\.test\.ts) \([^)]*\) (\d+)ms/;
const seen = {};
for (const id of runs) {
  const log = execFileSync('gh', ['run', 'view', id, '--log'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  for (const raw of log.split('\n')) {
    const text = raw
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/\^\[\[[0-9;]*m/g, '')
      .split('\t')
      .slice(2)
      .join('\t')
      .replace(/^\S+Z /, '');
    const m = FILE_LINE.exec(text);
    if (m) seen[m[1]] = Math.max(seen[m[1]] ?? 0, Math.round(Number(m[2]) / 100) / 10);
  }
}
const old = JSON.parse(readFileSync(FILE, 'utf8'));
const seconds = { ...old.seconds, ...seen };
const sorted = Object.fromEntries(Object.entries(seconds).sort(([a], [b]) => (a < b ? -1 : 1)));
writeFileSync(FILE, `${JSON.stringify({ ...old, runs, seconds: sorted }, null, 2)}\n`);
process.stdout.write(`${Object.keys(seen).length} files measured in run(s) ${runs.join(', ')}; ${Object.keys(sorted).length} in the list\n`);
