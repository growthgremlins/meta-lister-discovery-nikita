// Smoke checker for scripts/measure-headed-browser.mjs output (the JSON lines on its stdout).
// It checks that the HARNESS ran end to end, not the thresholds: it never fails on a PASS/FAIL result, because a shared
// CI runner can legitimately miss T5 or the CPU figure. It fails on an error record (the script writes every page-load
// failure and page loss as one), a line that is not JSON, a missing meta or summary record, a missing expected
// measurement record, a T6 record without a recovery time, or a T7 record whose left count is not 0.
// Usage: node scripts/check-measure-smoke.mjs <jsonl-file> --accounts 1,2
// It runs on every load, with no entry-module check: a check that is false would exit 0 without checking anything, and the
// CI step accepts any exit 0. The pure checks live in scripts/lib/measure-smoke.mjs, which the tests import.
import { readFileSync } from 'node:fs';
import { checkMeasureSmoke } from './lib/measure-smoke.mjs';

const argv = process.argv.slice(2);
const file = argv[0];
const ai = argv.indexOf('--accounts');
const accounts = ai >= 0 ? String(argv[ai + 1] ?? '').split(',').map(Number) : [];
if (!file || file.startsWith('--') || accounts.length === 0 || accounts.some((n) => !Number.isInteger(n) || n < 1 || n > 4)) {
  process.stderr.write('Usage: node scripts/check-measure-smoke.mjs <jsonl-file> --accounts 1,2\n');
  process.exit(2);
}
const res = checkMeasureSmoke(readFileSync(file, 'utf8'), accounts);
if (res.ok) {
  process.stdout.write('measure smoke OK: all expected records present, no error record (thresholds are not judged here)\n');
} else {
  process.stderr.write(`measure smoke FAILED:\n${res.problems.map((p) => `  - ${p}`).join('\n')}\n`);
  process.exit(1);
}
