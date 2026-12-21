// Usage: node --import tsx scripts/pilot-secret-scan.ts --backup <backup folder> <folder> [<folder> ...]
// Before evidence leaves this PC: looks for secrets in each folder. Known secrets are the testmarket control token
// (TESTMARKET_CONTROL_TOKEN) and every device and staff token the pilot cloud issued, recognised by the sha256 the
// cloud stored. Those hashes come from a temporary copy of <backup folder>/pglite, never from the live data folder.
// Private keys, tm_sid cookie values, bearer tokens and password fields are found by pattern
// (test/helpers/secret-scan.ts). Prints one line per finding (folder, file, line, kind), never the secret itself.
// Exit codes: 0 nothing found, 1 findings, 2 usage.
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../src/cloud/db/db.js';
import { scanForSecrets } from '../test/helpers/secret-scan.js';

const USAGE = 'Usage: node --import tsx scripts/pilot-secret-scan.ts --backup <backup folder> <folder> [<folder> ...]';

function usage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

function args() {
  try {
    return parseArgs({ allowPositionals: true, options: { backup: { type: 'string' } } });
  } catch (err) {
    return usage((err as Error).message);
  }
}

const { values, positionals } = args();
const backup = values.backup;
if (!backup || positionals.length === 0) usage('give --backup and at least one folder');
const pgliteDir = path.join(backup, 'pglite');
if (!existsSync(pgliteDir)) usage(`no pglite folder in ${backup}`);
for (const folder of positionals) if (!existsSync(folder)) usage(`no such folder: ${folder}`);

// Read the token hashes from a throw-away copy: opening the backup itself could change it.
const copy = mkdtempSync(path.join(tmpdir(), 'meta-lister-scan-'));
let hashes: string[] = [];
try {
  cpSync(pgliteDir, path.join(copy, 'pglite'), { recursive: true });
  const db = await openDb({ kind: 'pglite', dataDir: path.join(copy, 'pglite') });
  try {
    const rows = await db.query<{ token_hash: string }>('SELECT token_hash FROM device_tokens UNION ALL SELECT token_hash FROM staff_tokens');
    hashes = rows.map((row) => row.token_hash);
  } finally {
    await db.close();
  }
} finally {
  rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const controlToken = process.env['TESTMARKET_CONTROL_TOKEN'] ?? '';
const knownSecrets = controlToken ? [controlToken] : [];
let count = 0;
for (const folder of positionals) {
  for (const finding of scanForSecrets(folder, { knownSecrets, knownSecretHashes: hashes })) {
    count++;
    console.log(`${folder}  ${finding.file}:${finding.line}  ${finding.kind}`);
  }
}
if (count === 0) {
  console.log(`no secrets found in ${positionals.length} folders`);
} else {
  console.log(`${count} findings`);
  process.exitCode = 1;
}
