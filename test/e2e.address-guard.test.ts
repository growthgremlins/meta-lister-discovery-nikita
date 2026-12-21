import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Stack } from './helpers/stack.js';

/**
 * An account row that already holds a live-site address (written before the cloud refused them, or by hand): the
 * worker must refuse it once, with the final reason EXTERNAL_GATE_NOT_PASSED, and never open it.
 */

let s: Stack;

beforeAll(async () => {
  s = await Stack.start('address-guard');
  await s.startWorker();
}, 120_000);

afterAll(async () => {
  if (!s) return;
  s.evidence.writeSummary(['Flow: an existing account row is given a public web address -> inbox sync job -> the worker refuses it before opening it. testmarket only.']);
  await s.close();
});

describe('an existing account with a public web address', () => {
  it('fails its job once with EXTERNAL_GATE_NOT_PASSED and is never retried', async () => {
    // A reserved name that never resolves: even before the guard exists (the red run), nothing reaches a real site.
    await s.t.cloud.db.query('UPDATE accounts SET platform_base_url = $1 WHERE account_id = $2', ['https://example.invalid', s.accountId]);
    const sync = await s.admin('POST', `/v1/admin/accounts/${s.accountId}/sync-inbox`);
    const job = await s.waitForJob(sync.job.job_id, ['FAILED']);
    expect(job).toMatchObject({ state: 'FAILED', failure_reason: 'EXTERNAL_GATE_NOT_PASSED', attempt_no: 1 });
    // testmarket's platform gate always passes, so this reason can only come from the address guard. One claim and one
    // completion: refused once, never retried (the cloud keeps no result for a not-sent failure, so the history is the proof).
    expect((job.history as { action: string }[]).map((h) => h.action)).toEqual(['JOB_CLAIMED', 'JOB_COMPLETED']);
    s.evidence.gate('G-address-guard', 'Account with a public web address: refused by the worker once, never opened, never retried', true, {
      job_id: job.job_id,
      failure_reason: job.failure_reason,
      attempt_no: job.attempt_no,
    });
  }, 120_000);
});
