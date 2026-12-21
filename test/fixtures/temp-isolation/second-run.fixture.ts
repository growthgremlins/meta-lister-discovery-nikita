import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'vitest';

// Runs only inside the second test run that test/harness.temp-isolation.test.ts starts. It reports the temp folder this
// run sees, says it is running, and (with TEMP_ISOLATION_WAIT=1) stays running until the first run says "go".
test('second run', async () => {
  const signals = process.env.TEMP_ISOLATION_SIGNALS;
  if (!signals) throw new Error('TEMP_ISOLATION_SIGNALS is not set');
  writeFileSync(path.join(signals, 'child-temp'), tmpdir());
  writeFileSync(path.join(signals, 'ready'), '');
  if (process.env.TEMP_ISOLATION_WAIT !== '1') return;
  const end = Date.now() + 30_000;
  while (!existsSync(path.join(signals, 'go'))) {
    if (Date.now() > end) throw new Error('the first run never said go');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
