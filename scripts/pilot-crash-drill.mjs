import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// FAULT DRILL for the demo, on the owned test app only. Watches the worker's attempt journal and kills the worker the
// moment an attempt is marked MAYBE_SENT (the cloud said "go" and the browser action is starting). When the worker
// starts again it records that attempt as UNKNOWN, and the cloud must resolve it by looking (pilot-demo.ts reconcile),
// never by sending again. It only reads the journal (opened read-only). On the box, run it as the worker's own account
// (docs/ops/DEMO_RUNBOOK.md, section 8), never as root.
//   node --disable-warning=ExperimentalWarning scripts/pilot-crash-drill.mjs --data-dir WORKER_DATA_DIR --pid WORKER_PID [--timeout 300]
const USAGE = 'Usage: node --disable-warning=ExperimentalWarning pilot-crash-drill.mjs --data-dir WORKER_DATA_DIR --pid WORKER_PID [--timeout SECONDS]';

let parsed;
try {
  parsed = parseArgs({ options: { 'data-dir': { type: 'string' }, pid: { type: 'string' }, timeout: { type: 'string' } } });
} catch (err) {
  console.error(`${err.message}\n${USAGE}`);
  process.exit(2);
}
const { values } = parsed;
const dataDir = values['data-dir'];
const pid = Number(values.pid);
if (!dataDir || !Number.isInteger(pid) || pid <= 0) {
  console.error(USAGE);
  process.exit(2);
}
const journalFile = path.join(path.resolve(dataDir), 'journal.db');
if (!existsSync(journalFile)) {
  console.error(`No worker journal at ${journalFile}. Pass the worker's data folder (the one that holds identity.json).`);
  process.exit(2);
}

const db = new DatabaseSync(journalFile, { readOnly: true }); // node:sqlite has `readOnly` in Node 22.17.1
/** @returns {{ job_id: string, attempt_no: number, kind: string, state: string }[]} */
const rows = () => db.prepare('SELECT job_id, attempt_no, kind, state FROM attempts').all();
const key = (row) => `${row.job_id}#${row.attempt_no}`;
const stale = new Set(rows().filter((row) => row.state === 'MAYBE_SENT').map(key));
const deadline = Date.now() + Number(values.timeout ?? 300) * 1000;
console.log(`Watching ${journalFile}. Start a listing job now (publish, update or retire).`);

let fired;
while (!fired && Date.now() < deadline) {
  try {
    fired = rows().find((row) => row.state === 'MAYBE_SENT' && !stale.has(key(row)));
  } catch {
    fired = undefined; // the worker may be writing; look again
  }
  if (!fired) await new Promise((resolve) => setTimeout(resolve, 20));
}
db.close();

if (!fired) {
  console.error('No attempt reached MAYBE_SENT before the timeout; nothing was killed.');
  process.exit(1);
}
try {
  process.kill(pid, 'SIGKILL');
} catch (err) {
  console.error(`Could not kill pid ${pid}: ${err.message}`);
  process.exit(1);
}
console.log(`Killed worker pid ${pid} while ${fired.kind} ${fired.job_id} attempt ${fired.attempt_no} was MAYBE_SENT.`);
