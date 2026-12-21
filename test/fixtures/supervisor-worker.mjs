// TEST FIXTURE: a stand-in worker process that owns one profile through the integrated BrowserSupervisor (kernel guard)
// and then just waits, so a test can SIGKILL it mid-life the way a worker crash would.
//   node --import tsx supervisor-worker.mjs <profilesDir> <accountId> <lockRoot>
import { BrowserSupervisor } from '../../src/worker/browser.ts';
import { KernelProfileGuard } from '../../src/worker/profile_guard.ts';
import { validateLockRoot } from '../../src/infrastructure/runtime/profile_lock.ts';
import { findProfileProcesses } from '../../src/infrastructure/runtime/process_reconciliation.ts';

const [profilesDir, accountId, lockRoot] = process.argv.slice(2);
const supervisor = new BrowserSupervisor(profilesDir, {
  headless: true,
  guard: new KernelProfileGuard({ lockRoot: validateLockRoot(lockRoot), pollMs: 50, reconcileTimeoutMs: 20_000 }),
});
const page = await supervisor.page(accountId);
await page.goto('data:text/html,<p>old worker</p>');
const { processes } = await findProfileProcesses(supervisor.profileDir(accountId));
process.stdout.write(`${JSON.stringify({ ready: true, worker: process.pid, browser: processes })}\n`);
setInterval(() => void page.evaluate(() => Date.now()).catch(() => undefined), 200);
