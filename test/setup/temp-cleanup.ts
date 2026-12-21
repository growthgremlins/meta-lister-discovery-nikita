import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, inject } from 'vitest';

/**
 * Tests make their scratch folders with mkdtemp in the temp folder, named meta-lister-*. Many hold a copy of the pilot
 * database (tens of MB each): on 2026-11-06 one day of runs left 1.65 GB behind and filled this PC's disk. This removes
 * every such folder a test file created, once the file is done.
 *
 * The temp folder is this run's own (test/setup/private-temp.ts), set here before the test file loads, so another test
 * run on the same PC neither sees these folders nor has its own deleted here (issue #19). Test files of one run go one
 * at a time (vitest.config.ts, fileParallelism: false), so a folder that appears while this file runs belongs to it.
 */
const runTemp = inject('runTemp');
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = runTemp;

const PREFIX = 'meta-lister-';
const scratchFolders = () => readdirSync(runTemp).filter((name) => name.startsWith(PREFIX));
const before = new Set(scratchFolders());

afterAll(() => {
  for (const name of scratchFolders()) {
    if (before.has(name)) continue;
    try {
      rmSync(path.join(runTemp, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Still held by a process that has not let go yet: leave it rather than fail the test file.
    }
  }
});
