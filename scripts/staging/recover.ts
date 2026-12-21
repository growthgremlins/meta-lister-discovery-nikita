import { randomInt } from 'node:crypto';
import { solidPng } from '../../test/helpers/png.js';
import { Operator } from './drill.js';
import { http, printFailure, STAGING_CMD, StepFailure, waitUntil, type Json, type StackState } from './lib.js';

// The recovery drill, on a stack the onboarding drill has set up (STAGING ONLY, testmarket only):
//   1. the worker is killed hard while it polls, then restarted: it reconnects and does no work twice
//   2. the cloud is restarted on the same data folder: no migration runs again, runs and plans carry on
//   3. a listing is sent while testmarket's answer is held, the worker is killed: the job is UNKNOWN, and the
//      ordinary reconcile command settles it by looking, never by sending again

const TERMINAL = ['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'];

async function listingsOnTestmarket(state: StackState): Promise<Json[]> {
  return (await http(`${state.testmarket_url}/__control/state`, { headers: { 'x-control-token': state.testmarket_control_token } })).listings;
}

async function createJobs(op: Operator): Promise<Json[]> {
  return (await op.api('GET', '/v1/admin/jobs')).filter((j: Json) => j.kind === 'CREATE_LISTING');
}

async function restartWorker(op: Operator, why: string): Promise<void> {
  const killed = await op.supervisor('/worker/kill', {});
  console.log(`  worker killed hard (${why}; pid ${killed.killed ?? 'none'})`);
  const since = Date.now();
  const started = await op.supervisor('/worker/start', {});
  if (!(await op.workerSeen(since))) {
    throw new StepFailure('the restarted worker did not reach the cloud within 60 s', 'it crashed while recovering its attempt journal', `read the newest worker log in ${op.state.logs_dir}`);
  }
  console.log(`  worker reconnected (pid ${started.pid})`);
}

async function part1(op: Operator): Promise<void> {
  const before = { jobs: (await createJobs(op)).length, listings: (await listingsOnTestmarket(op.state)).length };
  await restartWorker(op, 'mid-poll');
  const account = op.accounts[0];
  const sync = await op.cli(['sync-inbox', '--account', account.account_id, '--wait', '--timeout-s', '90'], 'running an inbox sync after the restart');
  if (sync.state !== 'VERIFIED') throw new StepFailure(`the inbox sync after the restart ended ${sync.state}`, 'the worker did not pick up work after reconnecting', `read the newest worker log in ${op.state.logs_dir}`);
  const after = { jobs: (await createJobs(op)).length, listings: (await listingsOnTestmarket(op.state)).length };
  if (after.jobs !== before.jobs || after.listings !== before.listings) {
    throw new StepFailure(`work was repeated: listing jobs ${before.jobs} -> ${after.jobs}, testmarket listings ${before.listings} -> ${after.listings}`, 'a job was handed out twice after the restart', 'report it with the logs; this is a product bug');
  }
  console.log(`  inbox sync job ${sync.job_id} VERIFIED; no duplicate work (${after.jobs} listing jobs, ${after.listings} testmarket listings, as before)`);
}

async function part2(op: Operator): Promise<void> {
  const before = { jobs: (await createJobs(op)).length, runs: (await op.api('GET', `/v1/admin/inventory/runs?source_id=${op.sourceId}`)).length };
  const restarted = await op.supervisor('/cloud/restart', {});
  op.state.cloud_control_url = restarted.control_url;
  console.log(`  cloud restarted on the same data folder; migrations applied on restart: ${restarted.migrations_applied}`);
  if (restarted.migrations_applied !== 0) {
    throw new StepFailure(`${restarted.migrations_applied} migrations ran again on restart`, 'the migration ledger did not survive the restart', 'report it with the cloud logs; this is a product bug');
  }
  await op.login();
  const since = Date.now();
  if (!(await op.workerSeen(since))) throw new StepFailure('the worker did not reconnect to the restarted cloud within 60 s', 'it gave up after the cloud went away', `read the newest worker log in ${op.state.logs_dir}`);
  console.log('  worker reconnected to the restarted cloud');
  const runs = await op.api('GET', `/v1/admin/inventory/runs?source_id=${op.sourceId}`);
  if (runs.length < before.runs) throw new StepFailure('sync runs are missing after the restart', 'the cloud opened a different data folder', 'report it with the cloud logs');
  const { run_id } = await op.api('POST', `/v1/admin/inventory/sources/${op.sourceId}/run`, {});
  // A larger website (the discovery profile's 240 cars at one page a second) needs longer than the default 2 minutes.
  const syncWaitMs = Number(process.env['STAGING_SYNC_WAIT_MS'] ?? '') || 120_000;
  const run = await waitUntil(syncWaitMs, async () => {
    const r = await op.api('GET', `/v1/admin/inventory/runs/${run_id}`);
    return r.state === 'RUNNING' ? null : r;
  }, 500);
  if (run?.state !== 'SUCCEEDED') throw new StepFailure(`the sync after the restart ended ${run?.state ?? 'RUNNING'}`, 'the website or the sync scheduler', `GET ${op.state.cloud_url}/v1/admin/inventory/runs/${run_id}`);
  const plan = await op.cloudControl('/plan', { dealership_id: op.dealershipId });
  if (plan.queued.length > 0 || (await createJobs(op)).length !== before.jobs) {
    throw new StepFailure(`planning after the restart queued ${plan.queued.length} new listings`, 'the restarted cloud forgot what is already listed', 'report it with the cloud logs; this is a product bug');
  }
  console.log(`  data kept: ${runs.length} earlier sync runs; new sync run SUCCEEDED; planning queued nothing new (${plan.skipped.length} already handled)`);
}

async function part3(op: Operator): Promise<string> {
  const vin = `1M8GDM9AXKP7${String(randomInt(0, 100_000)).padStart(5, '0')}`;
  const vehicle = await op.api('POST', '/v1/admin/vehicles', {
    dealership_id: op.dealershipId,
    vin,
    stock_number: `RCV-${vin.slice(-5)}`,
    year: 2019,
    make: 'Staging',
    model: 'Recovery',
    trim: 'Drill',
    mileage: 42_000,
    price_cents: 1_999_900,
    description: 'STAGING recovery drill vehicle (testmarket only).',
    photos: [{ content_type: 'image/png', data_base64: solidPng(64, 48, [40, 90, 160]).toString('base64') }],
  });
  await op.supervisor('/faults/hold-create', {});
  const account = op.accounts[op.accounts.length - 1];
  const { job } = await op.api('POST', '/v1/admin/listings', { account_id: account.account_id, vehicle_id: vehicle.vehicle_id });
  console.log(`  listing job ${job.job_id} sent while testmarket's answer is held back`);
  const sending = await waitUntil(90_000, async () => {
    const j = await op.api('GET', `/v1/admin/jobs/${job.job_id}`);
    const posted = (await listingsOnTestmarket(op.state)).some((l: Json) => l.vin === vin);
    return j.state === 'SENDING' && posted ? j : TERMINAL.includes(j.state) ? Promise.reject(new Error(`job ended ${j.state} before the send`)) : null;
  }, 250);
  if (!sending) throw new StepFailure('the listing job never reached SENDING with the listing on testmarket', 'the worker did not pick the job up', `read the newest worker log in ${op.state.logs_dir}`);
  await restartWorker(op, 'after testmarket made the listing, before the worker heard back');
  const unknown = await waitUntil(60_000, async () => {
    const j = await op.api('GET', `/v1/admin/jobs/${job.job_id}`);
    return j.state === 'UNKNOWN' ? j : null;
  }, 500);
  if (!unknown) throw new StepFailure('the interrupted job did not become UNKNOWN', 'the worker did not recover its unfinished attempt', `read the newest worker log in ${op.state.logs_dir}`);
  console.log(`  job is UNKNOWN (${unknown.failure_reason}); nothing is resent blindly`);
  await op.supervisor('/faults/clear', {});
  const r = await op.cli(['reconcile', '--id', job.job_id], 'asking the worker to look for the listing');
  const verify = await op.cli(['job', '--id', r.verify_job_id, '--wait', '--timeout-s', '90'], 'waiting for the check');
  const settled = await op.api('GET', `/v1/admin/jobs/${job.job_id}`);
  const copies = (await listingsOnTestmarket(op.state)).filter((l: Json) => l.vin === vin).length;
  if (settled.state !== 'VERIFIED' || copies !== 1) {
    throw new StepFailure(`after the check the job is ${settled.state} and testmarket has ${copies} listing(s) for ${vin}`, 'the check did not find the listing it made', `node ops/tools/meta-lister-admin.mjs job --id ${verify.job_id}`);
  }
  console.log(`  check ${verify.job_id} ${verify.state} (present: ${verify.result?.present}); reconciled: VERIFIED (job ${job.job_id}); testmarket has exactly 1 listing for ${vin}`);
  return job.job_id;
}

export async function recover(state: StackState, dir: string): Promise<number> {
  console.log(`Recovery drill on the staging stack in ${dir} (STAGING, testmarket only)`);
  const op = new Operator(state, dir);
  const parts: [string, () => Promise<unknown>][] = [
    ['setup', async () => {
      await op.login();
      await op.needAccounts();
      await op.needSource();
      if (op.accounts.some((a: Json) => a.status !== 'READY')) {
        throw new StepFailure('the accounts are not signed in', 'the onboarding drill has not finished', `${STAGING_CMD} drill --dir "${dir}"`);
      }
    }],
    ['1/3 worker killed mid-poll', () => part1(op)],
    ['2/3 cloud restarted on the same data', () => part2(op)],
    ['3/3 lost answer -> UNKNOWN -> reconcile', () => part3(op)],
  ];
  for (const [label, run] of parts) {
    if (label !== 'setup') console.log(`[${label}]`);
    try {
      await run();
    } catch (err) {
      const failure = err instanceof StepFailure ? err : new StepFailure(`${label}: ${(err as Error).message}`, 'an unexpected error (a bug in the staging tools or the product)', `read the logs in ${state.logs_dir}`);
      await op.supervisor('/faults/clear', {}).catch(() => undefined);
      printFailure(label, failure);
      return failure.exitCode;
    }
  }
  console.log('Recovery drill finished: worker and cloud restarts did no work twice; the UNKNOWN was settled by looking. Results are testmarket only.');
  return 0;
}
