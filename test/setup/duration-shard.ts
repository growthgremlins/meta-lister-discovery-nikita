import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

/**
 * CI splits a test run over several machines with `--shard=<i>/<n>` (.github/workflows/ci.yml). Vitest's own split
 * gives every shard the same NUMBER of files, so one shard can get the slowest files and run twice as long as the
 * others (measured on CI run 47438922086: e2e in 3 shards 3.2 / 8.9 / 10.7 minutes). This split uses the measured
 * seconds per file in test/setup/test-durations.json and hands each file, slowest first, to the shard with the least
 * work so far. A file that is not in the list counts as the median file. Every shard sees the same file list and
 * computes the same split, so each file runs in exactly one shard and none is left out. Without --shard nothing
 * changes: the files still run one at a time, in vitest's usual order.
 */
const DURATIONS = new URL('./test-durations.json', import.meta.url);

export function splitByDuration(files: readonly string[], count: number, seconds: Readonly<Record<string, number>>): string[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a whole number of at least 1, got ${count}`);
  const known = files.map((file) => seconds[file]).filter((s): s is number => typeof s === 'number' && s >= 0);
  known.sort((a, b) => a - b);
  const median = known.length > 0 ? known[Math.floor(known.length / 2)]! : 1;
  const weight = (file: string) => seconds[file] ?? median;
  const order = [...new Set(files)].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ total: 0, files: [] as string[] }));
  for (const file of order) {
    let lightest = shards[0]!;
    // Equal work (files measured at 0 s): the shard with fewer files, so quick files still spread out.
    for (const shard of shards) {
      if (shard.total < lightest.total || (shard.total === lightest.total && shard.files.length < lightest.files.length)) lightest = shard;
    }
    lightest.total += weight(file);
    lightest.files.push(file);
  }
  return shards.map((shard) => shard.files);
}

export function readDurations(): Record<string, number> {
  const parsed = JSON.parse(readFileSync(DURATIONS, 'utf8')) as { seconds?: Record<string, number> };
  return parsed.seconds ?? {};
}

export class DurationShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const key = (spec: TestSpecification) => path.relative(this.ctx.config.root, spec.moduleId).split(path.sep).join('/');
    const mine = new Set(splitByDuration(files.map(key), shard.count, readDurations())[shard.index - 1]);
    return files.filter((spec) => mine.has(key(spec)));
  }
}
