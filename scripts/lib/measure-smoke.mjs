// Pure checks behind scripts/check-measure-smoke.mjs (that file is only the CLI and runs on every load).
// They check that the HARNESS ran end to end, not the thresholds: see the CLI's header.

/** Record-name prefixes the measure script emits for the given account counts (names taken from its record() calls). */
export function expectedPrefixes(accounts) {
  const names = ['T1 Xvfb ready'];
  for (const n of accounts) {
    names.push(`T3 idle PSS per account (n=${n})`, `T5 idle CPU per account (n=${n})`);
    if (n === 2) names.push('T4 two accounts total');
    names.push(`T6 display recovery (n=${n})`, `T7 clean teardown (n=${n})`);
  }
  names.push('T2 headed browser ready', 'ADR-03 topology comparison');
  return names;
}

/** Pure check. Returns { ok, problems: string[] }. `text` is the whole stdout, `accounts` an array of numbers. */
export function checkMeasureSmoke(text, accounts) {
  const problems = [];
  const records = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    if (raw.trim() === '') return;
    try {
      const rec = JSON.parse(raw);
      if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('not an object');
      records.push(rec);
    } catch {
      problems.push(`line ${idx + 1} is not a JSON object: ${raw.slice(0, 120)}`);
    }
  });
  for (const r of records) if (r.test === 'error') problems.push(`error record: ${String(r.message ?? '').slice(0, 200)}`);
  for (const r of records) {
    if (typeof r.test !== 'string') continue;
    // Recovery and teardown are functional results, not thresholds: no recovery or a leftover process is a broken harness.
    if (r.test.startsWith('T6 display recovery') && typeof r.actual?.seconds !== 'number') problems.push(`${r.test} did not recover (seconds=${r.actual?.seconds})`);
    if (r.test.startsWith('T7 clean teardown') && r.actual?.left !== 0) problems.push(`${r.test} left processes behind (left=${r.actual?.left})`);
  }
  if (!records.some((r) => r.test === 'meta')) problems.push('meta record is missing');
  if (!records.some((r) => r.test === 'summary')) problems.push('summary record is missing');
  for (const prefix of expectedPrefixes(accounts)) {
    if (!records.some((r) => typeof r.test === 'string' && r.test.startsWith(prefix))) problems.push(`missing measurement record: ${prefix}`);
  }
  return { ok: problems.length === 0, problems };
}
