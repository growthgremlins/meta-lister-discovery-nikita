import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';

/**
 * Gives each test run (one `vitest` process) a private temp folder, mlp-run-*, inside the system temp folder.
 * test/setup/temp-cleanup.ts points TEMP, TMP and TMPDIR at it before every test file, and the processes the tests start
 * inherit it. So a second run on the same PC (two agents, or a person and an agent) cannot delete this run's scratch
 * folders, and this run cannot delete theirs (issue #19). The name is not meta-lister-*, because checkouts from before
 * this change still sweep those from the system temp folder.
 *
 * The folder is removed when the run ends. A run that was killed leaves it behind; the next run removes mlp-run-*
 * folders that nothing has changed for 6 hours (a full `npm run test:ci` takes well under an hour). Limit: a watch-mode
 * `npx vitest` left idle for 6 hours can lose its folder to another run.
 */
export const RUN_PREFIX = 'mlp-run-';
const STALE_MS = 6 * 60 * 60 * 1000;

declare module 'vitest' {
  export interface ProvidedContext {
    /** The system temp folder as this run found it. */
    systemTemp: string;
    /** This run's private temp folder. */
    runTemp: string;
  }
}

const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

export default function setup(project: TestProject) {
  const systemTemp = tmpdir();
  for (const name of readdirSync(systemTemp)) {
    if (!name.startsWith(RUN_PREFIX)) continue;
    const dir = path.join(systemTemp, name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > STALE_MS) remove(dir);
    } catch {
      // Gone already, or still held by a process: leave it.
    }
  }
  const runTemp = mkdtempSync(path.join(systemTemp, RUN_PREFIX));
  project.provide('systemTemp', systemTemp);
  project.provide('runTemp', runTemp);
  return () => {
    try {
      remove(runTemp);
    } catch {
      // Still held by a process that has not let go yet: a later run removes it after 6 hours.
    }
  };
}
