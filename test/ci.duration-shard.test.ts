import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readDurations, splitByDuration } from './setup/duration-shard.js';

// CI's shard split (test/setup/duration-shard.ts): every test file in exactly one shard, balanced by measured seconds.
const allTestFiles = readdirSync('test')
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => `test/${name}`);

describe('CI shard split by measured duration', () => {
  it('puts every test file in exactly one shard, for any shard count', () => {
    const seconds = readDurations();
    for (const count of [1, 2, 3, 4, 5, 7]) {
      const shards = splitByDuration(allTestFiles, count, seconds);
      expect(shards).toHaveLength(count);
      const flat = shards.flat();
      expect(flat).toHaveLength(allTestFiles.length);
      expect(new Set(flat)).toEqual(new Set(allTestFiles));
    }
  });

  it('gives the same split on every call, whatever order the files come in', () => {
    const seconds = readDurations();
    const a = splitByDuration(allTestFiles, 4, seconds);
    const b = splitByDuration([...allTestFiles].reverse(), 4, seconds);
    expect(b).toEqual(a);
  });

  it('balances by seconds, not by file count', () => {
    const seconds = { 'test/slow.test.ts': 100, 'test/a.test.ts': 10, 'test/b.test.ts': 10, 'test/c.test.ts': 10 };
    const shards = splitByDuration(Object.keys(seconds), 2, seconds);
    expect(shards).toEqual([['test/slow.test.ts'], ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']]);
  });

  it('counts a file missing from the list as the median file, and still runs it', () => {
    const seconds = { 'test/a.test.ts': 1, 'test/b.test.ts': 5, 'test/c.test.ts': 9 };
    const shards = splitByDuration(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/new.test.ts'], 2, seconds);
    // new weighs 5 (the median): c 9 + a 1 against b 5 + new 5. Counted as 0 or 1 it would join b and a instead.
    expect(shards).toEqual([
      ['test/c.test.ts', 'test/a.test.ts'],
      ['test/b.test.ts', 'test/new.test.ts'],
    ]);
  });

  it('spreads files measured at 0 seconds over the shards instead of piling them on the first', () => {
    const seconds = { 'test/a.test.ts': 0, 'test/b.test.ts': 0, 'test/c.test.ts': 0, 'test/d.test.ts': 0 };
    const shards = splitByDuration(Object.keys(seconds), 2, seconds);
    expect(shards.map((files) => files.length)).toEqual([2, 2]);
  });

  it('refuses a shard count that is not a whole number of at least 1', () => {
    expect(() => splitByDuration(allTestFiles, 0, {})).toThrow(/at least 1/);
    expect(() => splitByDuration(allTestFiles, 1.5, {})).toThrow(/at least 1/);
  });
});
