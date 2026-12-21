import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { AdminClient, explainFetchError, TestmarketControl, type Json } from './lib/pilot-api.js';
import * as demo from './lib/pilot-demo.js';

// Day-2 demo helper (docs/ops/DEMO_RUNBOOK.md). Every command is one or two calls to the cloud's admin API (as the
// dealership admin) or to testmarket's control API (the simulated buyer). Load the settings first:
//   . .\scripts\pilot-env.ps1 -AskDemoPassword
//   node --import tsx scripts/pilot-demo.ts <command> [options]
const USAGE = `Usage: node --import tsx scripts/pilot-demo.ts <command> [options]
  status
  ready     --account ACCOUNT_ID|USERNAME   (rehearsal only, after the TEST FIXTURE sign-in; never for a paused account)
  vehicle   --vin VIN --stock STOCK --year YYYY --make MAKE --model MODEL [--trim TRIM] --mileage MILES --price DOLLARS --photos FOLDER [--description TEXT]
  publish   --vehicle VEHICLE_ID [--account ACCOUNT_ID|USERNAME] [--wait]
  update    --listing LISTING_ID --price DOLLARS [--wait]
  buyer     --listing LISTING_ID --name "BUYER NAME" --message "TEXT"
  sync      [--account ACCOUNT_ID|USERNAME] [--wait]
  leads
  retire    --listing LISTING_ID [--wait]
  unknown
  reconcile --job JOB_ID [--wait]
  wait      --job JOB_ID
  evidence  --out FOLDER [--screenshots FOLDER]`;

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        vin: { type: 'string' },
        stock: { type: 'string' },
        year: { type: 'string' },
        make: { type: 'string' },
        model: { type: 'string' },
        trim: { type: 'string' },
        mileage: { type: 'string' },
        price: { type: 'string' },
        photos: { type: 'string' },
        description: { type: 'string' },
        vehicle: { type: 'string' },
        account: { type: 'string' },
        listing: { type: 'string' },
        job: { type: 'string' },
        name: { type: 'string' },
        message: { type: 'string' },
        out: { type: 'string' },
        screenshots: { type: 'string' },
        wait: { type: 'boolean' },
      },
    });
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    process.exit(2);
  }
}

const { positionals, values } = readArgs();
const command = positionals[0] ?? '';
type Option = Exclude<keyof typeof values, 'wait'>;

function need(name: Option): string {
  const value = values[name];
  if (!value) {
    console.error(`--${name} is needed for "${command}".\n${USAGE}`);
    process.exit(2);
  }
  return value;
}

function whole(name: Option): number {
  const raw = need(name);
  if (!/^\d+$/.test(raw)) {
    console.error(`--${name} must be a whole number, not "${raw}".`);
    process.exit(2);
  }
  return Number(raw);
}

const env = process.env;
const missing = ['PILOT_CLOUD_URL', 'TESTMARKET_URL', 'TESTMARKET_CONTROL_TOKEN', 'PILOT_TENANT_ADMIN_EMAIL', 'PILOT_TENANT_ADMIN_PASSWORD'].filter((key) => !env[key]);
if (!command || missing.length > 0) {
  if (missing.length > 0) console.error(`Missing settings: ${missing.join(', ')}. Load them with: . .\\scripts\\pilot-env.ps1 -AskDemoPassword`);
  console.error(USAGE);
  process.exit(2);
}
const stateFile = env['PILOT_STATE_FILE'] || path.join(path.resolve(env['CLOUD_DATA_DIR'] || 'data/cloud'), 'pilot-seed.json');

const printJob = (job: Json) =>
  console.log(`${job.job_id}  ${job.kind}  ${job.state}  attempt ${job.attempt_no}${job.failure_reason ? `  (${job.failure_reason})` : ''}`);

async function main(): Promise<void> {
  const admin = await AdminClient.login(env['PILOT_CLOUD_URL']!, env['PILOT_TENANT_ADMIN_EMAIL']!, env['PILOT_TENANT_ADMIN_PASSWORD']!);
  if (!admin) throw new Error('Wrong dealership admin email or password (PILOT_TENANT_ADMIN_EMAIL / PILOT_TENANT_ADMIN_PASSWORD).');
  let dealershipId: unknown;
  try {
    dealershipId = (JSON.parse(readFileSync(stateFile, 'utf8')) as { dealership_id?: unknown }).dealership_id;
  } catch {
    dealershipId = undefined;
  }
  if (typeof dealershipId !== 'string') throw new Error(`No dealership id in ${stateFile}. Run scripts/pilot-seed.ts first.`);
  const ctx: demo.DemoContext = { admin, tm: new TestmarketControl(env['TESTMARKET_URL']!, env['TESTMARKET_CONTROL_TOKEN']!), dealershipId };
  const wait = (jobId: string) => demo.waitForJob(ctx, jobId, { onChange: printJob });

  switch (command) {
    case 'status': {
      const s = await demo.status(ctx);
      console.log(`Cloud       ${s.cloud}  (${admin.baseUrl})`);
      console.log(`testmarket  ${s.testmarket}  (${ctx.tm.baseUrl})`);
      if (s.devices.length === 0) console.log('Box         not paired yet');
      for (const d of s.devices) {
        const stats = d.stats ? `, worker ${d.stats.rss_mb} MB, box free ${d.stats.host_free_mb} of ${d.stats.host_total_mb} MB` : '';
        console.log(`Box         ${d.device_id} "${d.name}" ${d.status}, last seen ${d.seconds_since_seen ?? 'never'} s ago${stats}`);
      }
      for (const a of s.accounts) console.log(`Account     ${a.account_id} ${a.external_handle} ${a.status}${a.status_reason ? ` (${a.status_reason})` : ''}`);
      console.log(`Jobs        ${Object.entries(s.jobs).map(([state, n]) => `${state} ${n}`).join(', ') || 'none'}`);
      for (const j of s.unknown) console.log(`UNKNOWN     ${j.job_id} ${j.kind} (${j.failure_reason ?? 'no reason'}). Look, never resend: reconcile --job ${j.job_id} --wait`);
      break;
    }
    case 'ready': {
      const account = await demo.markReady(ctx, need('account'));
      console.log(`Account ${account.account_id} ${account.external_handle} is ${account.status}`);
      break;
    }
    case 'vehicle': {
      const vehicle = await demo.addVehicle(
        ctx,
        {
          vin: need('vin'),
          stockNumber: need('stock'),
          year: whole('year'),
          make: need('make'),
          model: need('model'),
          trim: values.trim,
          mileage: whole('mileage'),
          priceUsd: whole('price'),
          description: values.description,
        },
        path.resolve(need('photos')),
      );
      console.log(`Vehicle ${vehicle.vehicle_id} version ${vehicle.version}: ${vehicle.year} ${vehicle.make} ${vehicle.model} ${vehicle.trim}, $${vehicle.price_cents / 100}`);
      break;
    }
    case 'publish': {
      const r = await demo.publish(ctx, need('vehicle'), values.account);
      console.log(`Listing ${r.listing_id}, job ${r.job_id}${r.created ? '' : ' (already requested)'}`);
      if (values.wait) await wait(r.job_id);
      break;
    }
    case 'update': {
      const r = await demo.updatePrice(ctx, need('listing'), whole('price'));
      console.log(`Vehicle is now version ${r.vehicle_version}; update job ${r.job_id}`);
      if (values.wait) await wait(r.job_id);
      break;
    }
    case 'buyer': {
      const r = await demo.buyerMessage(ctx, need('listing'), need('name'), need('message'));
      console.log(`Simulated buyer message ${r.messageId} in thread ${r.threadId} (testmarket control API)`);
      break;
    }
    case 'sync': {
      const r = await demo.syncInbox(ctx, values.account);
      console.log(`Inbox sync job ${r.job_id}${r.created ? '' : ' (one was already waiting)'}`);
      if (values.wait) {
        const done = await wait(r.job_id);
        for (const replyJob of (done.result?.reply_jobs ?? []) as string[]) await wait(replyJob);
        for (const lead of await demo.leads(ctx)) {
          console.log(`Lead ${lead.lead_id} ${lead.status}: ${lead.buyer_handle} about listing ${lead.listing_id ?? '(unknown listing)'}: "${lead.first_message_body}"`);
        }
      }
      break;
    }
    case 'leads': {
      for (const lead of await demo.leads(ctx)) console.log(JSON.stringify(lead));
      break;
    }
    case 'retire': {
      const r = await demo.retire(ctx, need('listing'));
      console.log(`Retire job ${r.job_id}${r.created ? '' : ' (already requested)'}`);
      if (values.wait) await wait(r.job_id);
      break;
    }
    case 'unknown': {
      const jobs = await demo.unknownJobs(ctx);
      if (jobs.length === 0) console.log('No UNKNOWN jobs: every possible send so far was confirmed or provably not sent.');
      for (const job of jobs) printJob(job);
      break;
    }
    case 'reconcile': {
      const target = need('job');
      const r = await demo.reconcile(ctx, target);
      console.log(`Verification job ${r.job_id}${r.created ? '' : ' (already waiting)'}: the box looks on testmarket and never resends`);
      if (values.wait) {
        await wait(r.job_id);
        printJob(await admin.call('GET', `/v1/admin/jobs/${target}`));
        console.log('VERIFIED = the effect was there. FAILED (NOT_PRESENT_AFTER_RECONCILE) = it was not, and the cloud queued a fresh job for the same operation.');
      }
      break;
    }
    case 'wait': {
      printJob(await wait(need('job')));
      break;
    }
    case 'evidence': {
      const summary = await demo.collectEvidence(ctx, path.resolve(need('out')), values.screenshots ? path.resolve(values.screenshots) : undefined);
      console.log(`Evidence written: ${summary}`);
      break;
    }
    default:
      console.error(USAGE);
      process.exit(2);
  }
}

main().catch((err: unknown) => {
  console.error(explainFetchError(err) ?? (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
