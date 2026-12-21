import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { drill, Operator } from '../staging/drill.js';
import { control, DISCOVERY_PHOTO_HOST, http, printFailure, readState, REPO, sleep, StepFailure, TSX, waitUntil, type Json, type StackState } from '../staging/lib.js';
import { recover } from '../staging/recover.js';
import { solidPng } from '../../test/helpers/png.js';
import { writeSyntheticSite } from './site.js';

// `npm run discovery`: the whole product on one machine, for engineers evaluating it. DISCOVERY ONLY.
//
// It starts the staging stack (scripts/staging/, docs/ops/STAGING.md) with its discovery profile: the real cloud and
// dashboard on a disposable embedded Postgres (PGlite), the real box worker with headless Chromium, the testmarket
// (an owned stand-in for Facebook Marketplace) and a generated website of 240 synthetic vehicles. Everything listens
// on 127.0.0.1 only; the cloud's website fetcher resolves only reserved *.test names; no Facebook, GHL, AI model or
// production host is configured or reachable from it.
//
// Then it drives the same flows a dealership goes through, for real, against testmarket: pair the box, add four
// salespeople, sign each in through the dashboard's remote screen, read the website, plan and post listings, buyers
// message, the inbox is read, one account hits a login challenge, the worker is killed mid-post and recovers.
// Last, it adds about 30 days of SYNTHETIC history (scripts/discovery/seed.ts) so every dashboard page has content.
//
// The dashboard sign-in is a random password made for this run, printed at the end; nothing secret is in the repo.

const USAGE = `Usage: npm run discovery [-- --dir <folder>] [-- --quick]

  --dir    where the disposable stack lives (default: ${path.join(os.tmpdir(), 'dreidas-discovery')}); wiped on start
  --quick  skip the slower real flows (buyer messages, recovery drill, security check, site down, inbox failure) and only seed history

Stop with Ctrl-C. Every process, port and file it made is temporary.`;

const { values } = parseArgs({ args: process.argv.slice(2), options: { dir: { type: 'string' }, quick: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const dir = path.resolve(values.dir ?? path.join(os.tmpdir(), 'dreidas-discovery'));
const siteDir = path.join(os.tmpdir(), 'dreidas-discovery-site');
const supervisorLog = path.join(os.tmpdir(), 'dreidas-discovery-supervisor.log');
const say = (line: string) => console.log(`[discovery] ${line}`);
const ISOLATION_DROP = /^(META_LISTER_|DREIDAS_|GHL_|OPENAI|ANTHROPIC|PG[A-Z]*$|DATABASE_URL$|TEST_DATABASE_URL$)/;

async function main(): Promise<void> {
  // The worker drives Playwright's own Chromium build for the pinned playwright version (package.json).
  if (!existsSync(chromium.executablePath())) {
    throw new StepFailure('Playwright\'s Chromium is not installed', 'a fresh clone: browsers are downloaded separately', 'run: npx playwright install chromium   (then npm run discovery again)');
  }
  // Written fresh each run (a few seconds), so the site always matches this checkout's generator.
  rmSync(siteDir, { recursive: true, force: true });
  const vehicles = writeSyntheticSite(siteDir);
  say(`wrote the synthetic dealer website (${vehicles.length} vehicles) to ${siteDir}`);

  // Isolation by configuration: the stack starts from an environment without any switch that could point a part of it
  // at a real database, a model provider, GHL, Facebook or a box (they are all read from META_LISTER_*, DREIDAS_* and
  // the like). What is removed is named, never its value.
  const removed = Object.keys(process.env).filter((k) => ISOLATION_DROP.test(k));
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !ISOLATION_DROP.test(k)));
  if (removed.length) say(`not passed to the stack (production-capable settings): ${removed.join(', ')}`);
  say(`starting the stack in ${dir} (log: ${supervisorLog})`);
  const out = createWriteStream(supervisorLog);
  const stack = spawn(process.execPath, [...TSX, path.join(REPO, 'scripts', 'staging', 'staging.ts'), 'up', '--reset', '--dir', dir], {
    cwd: REPO,
    env: { ...env, STAGING_PROFILE: 'discovery', STAGING_DISCOVERY_SITE_DIR: siteDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  stack.stdout!.pipe(out);
  stack.stderr!.pipe(out);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    say('stopping the stack');
    try {
      const s = readState(dir);
      await control(s.control_url, s.control_token, '/down', {});
    } catch {
      stack.kill('SIGTERM');
    }
    await Promise.race([new Promise((r) => stack.once('exit', r)), sleep(30_000)]);
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  stack.once('exit', (code) => {
    if (!stopping) {
      console.error(`[discovery] the stack stopped unexpectedly (exit ${code}); see ${supervisorLog}`);
      process.exit(1);
    }
  });

  const state = await waitUntil(180_000, async () => {
    try {
      const s = readState(dir);
      return s.ready ? s : null;
    } catch {
      return null;
    }
  }, 500);
  if (!state) throw new StepFailure('the stack did not start in 180 s', 'a port, Chromium or the embedded database failed', `read ${supervisorLog}`);
  say(`stack up: cloud ${state.cloud_url}, testmarket ${state.testmarket_url}`);

  // 1. Onboarding, exactly as the staging drill does it: dealership, box pairing, four accounts, remote sign-in.
  if ((await drill(state, dir, ['dealership', 'pair', 'accounts', 'signin'], 'ridgeline')) !== 0) throw new Error('onboarding drill failed (see above)');

  const op = new Operator(state, dir);
  await op.login();
  await op.needDealership();

  // 2. The website: probe first (as staff would), then add it as the inventory source and run a full sync.
  await syncWebsite(op, state);

  // 3. Planning and posting: the real planner queues CREATE_LISTING jobs within each account's warm-up limit and the
  //    worker posts them on testmarket through each salesperson's browser profile.
  if ((await drill(state, dir, ['plan'], 'ridgeline')) !== 0) say('the plan step reported a problem (kept: it is part of what the dashboard shows)');

  if (!values.quick) {
    await buyersWrite(op, state);
    say('recovery drill (a few minutes): kill the worker, restart the cloud, cut off a post mid-send, reconcile it');
    process.env['STAGING_SYNC_WAIT_MS'] = '600000'; // the re-sync after the cloud restart reads all 240 pages again
    if ((await recover(state, dir)) !== 0) say('the recovery drill reported a problem (kept: see the jobs page)');
    await op.login(); // the cloud restarted
    await challengeOneAccount(op, state); // after the drill, which posts on the last salesperson's account
    await websiteDown(op, state);
    await inboxDown(op, state);
  }

  // 4. Synthetic history, labelled as such, so the pages show weeks of operation and not one afternoon.
  const seeded = await op.cloudControl('/seed', { dealership_id: op.dealershipId });
  say(`synthetic history added: ${Object.entries(seeded).map(([k, v]) => `${k} ${v}`).join(', ')}`);

  const fresh = readState(dir);
  console.log(`
================================================================================
 Meta Lister discovery environment is running (SYNTHETIC data, testmarket only)

 Dashboard:   ${fresh.cloud_url}/admin/login
 Sign in:     ${fresh.admin_email}
 Password:    ${fresh.admin_password}
              (random, made for this run only; stored in ${path.join(dir, 'stack.json')})

 Testmarket:  ${fresh.testmarket_url}/   (the owned Marketplace stand-in the worker posts to)
 Website:     ${fresh.extra_sites?.['discovery'] ?? '(none)'}   (synthetic dealer site, *.test)
 Logs:        ${fresh.logs_dir}

 Live view:   Dashboard > Browsers > an account ("Live") streams that salesperson's real
              (headless) Chromium. "Take control" is granted and audited, but input only
              reaches https facebook.com pages: on testmarket the picture goes blank.
 Stop:        Ctrl-C
================================================================================
`);
  await new Promise(() => {}); // keep running until Ctrl-C
}

async function syncWebsite(op: Operator, state: StackState): Promise<void> {
  const siteUrl = state.extra_sites?.['discovery'];
  if (!siteUrl) throw new Error('the stack has no discovery website (STAGING_DISCOVERY_SITE_DIR)');
  const probe = await op.cloudControl('/probe', { site_url: siteUrl });
  say(`website probe: ${probe.outcome.result} (${probe.outcome.kind ?? probe.outcome.reason ?? ''})`);
  const source = await op.api('POST', '/v1/admin/inventory/sources', {
    dealership_id: op.dealershipId,
    kind: 'website_structured',
    name: `${state.dealership_name} website`,
    base_url: siteUrl,
    authorization_note: 'DISCOVERY: synthetic website generated by scripts/discovery/site.ts; no real dealership website is read.',
    config: { minDelayMs: 250, maxPages: 400 },
  });
  // Photos come from the site's image host (as dealer sites use a CDN), read at the shortest pause the rules allow.
  await op.api('PUT', `/v1/admin/inventory/sources/${source.source_id}/sync-rules`, { photoHosts: [DISCOVERY_PHOTO_HOST], photoHostIntervalMs: 250 });
  const run = await op.api('POST', `/v1/admin/inventory/sources/${source.source_id}/run`, {});
  say(`inventory sync ${run.run_id} started (about 240 vehicle pages at one request a second, then the photos; about six minutes)`);
  const started = Date.now();
  let lastSaid = 0;
  const done = await waitUntil(20 * 60_000, async () => {
    const r = await op.api('GET', `/v1/admin/inventory/runs/${run.run_id}`);
    const minutes = Math.floor((Date.now() - started) / 60_000);
    if (r.state === 'RUNNING' && minutes > lastSaid) say(`  still syncing (${(lastSaid = minutes)} min)`);
    return r.state === 'RUNNING' ? null : r;
  }, 1500);
  if (!done) throw new StepFailure('the inventory sync did not finish in 20 minutes', 'the cloud stopped or the site is slow', `read the cloud log in ${state.logs_dir}`);
  say(`inventory sync ${done.state}: ${JSON.stringify(done.counts)}`);
}

const BUYER_LINES = [
  ['Hi, is this still available?', 'Great. Can I come see it Saturday morning?'],
  ['What is the lowest you would take for it?'],
  ['Does it have a clean title? Any accidents?', 'Ok thanks. Do you take trade-ins?'],
  ['Is the price negotiable?'],
  ['How many miles exactly? And is financing available?'],
];

/** Synthetic buyers write to the posted testmarket listings; staff then press "Check inbox now" for each account. */
async function buyersWrite(op: Operator, state: StackState): Promise<void> {
  // Two salespeople in REVIEW (each buyer message gets a reply draft for staff to approve), the others OFF. No AI key is
  // configured here, so the cloud stores those drafts FAILED with ASSISTANT_OFF and makes no model call.
  for (const handle of state.salespeople.slice(0, 2).map((p) => p.handle)) {
    const account = (await op.api('GET', '/v1/admin/accounts')).find((a: Json) => a.external_handle === handle);
    if (account) await op.api('POST', `/v1/admin/accounts/${account.account_id}/reply-mode`, { mode: 'REVIEW' });
  }
  const listings: Json[] = await op.api('GET', `/v1/admin/listings?dealership_id=${op.dealershipId}`);
  const live = listings.filter((l) => l.status === 'LIVE' && l.external_listing_id);
  let sent = 0;
  for (const [i, listing] of live.entries()) {
    const lines = BUYER_LINES[i % BUYER_LINES.length]!;
    let threadId: string | undefined;
    for (const body of lines) {
      const r = await http(`${state.testmarket_url}/__control/buyer-message`, {
        headers: { 'x-control-token': state.testmarket_control_token },
        body: { listingId: listing.external_listing_id, buyerName: `Synthetic Buyer ${i + 1}`, body, ...(threadId ? { threadId } : {}) },
      });
      threadId = r.threadId;
      sent++;
    }
  }
  say(`${sent} synthetic buyer messages written on ${live.length} testmarket listings; reading each inbox`);
  await op.loadAccounts();
  for (const account of op.accounts) await op.api('POST', `/v1/admin/accounts/${account.account_id}/sync-inbox`, {});
  await waitForQuiet(op, 'SYNC_INBOX', 120_000);
}

/** One salesperson's testmarket login now demands a security check, as Facebook sometimes does; staff must act. */
async function challengeOneAccount(op: Operator, state: StackState): Promise<void> {
  const person = state.salespeople[state.salespeople.length - 1]!;
  await http(`${state.testmarket_url}/__control/users/${person.handle}/challenge`, { headers: { 'x-control-token': state.testmarket_control_token }, body: { on: true } });
  await http(`${state.testmarket_url}/__control/users/${person.handle}/revoke-sessions`, { headers: { 'x-control-token': state.testmarket_control_token }, body: {} });
  const account = (await op.api('GET', '/v1/admin/accounts')).find((a: Json) => a.external_handle === person.handle);
  if (!account) return;
  // A post sent to that account now meets the security check before it fills the form: the attempt fails before
  // anything is sent, and the account is marked as needing a person. The vehicle is a one-off demo car, so the planner's listings are untouched.
  const vin = `1M8GDM9AXKP8${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`;
  const vehicle = await op.api('POST', '/v1/admin/vehicles', {
    dealership_id: op.dealershipId, vin, stock_number: `CHK-${vin.slice(-5)}`, year: 2020, make: 'Demo', model: 'Challenge', trim: 'Check',
    mileage: 31_000, price_cents: 2_149_900, description: 'SYNTHETIC demo vehicle for the security-check step (testmarket only).',
    photos: [{ content_type: 'image/png', data_base64: solidPng(64, 48, [150, 60, 40]).toString('base64') }],
  });
  const job = await op.api('POST', '/v1/admin/listings', { account_id: account.account_id, vehicle_id: vehicle.vehicle_id }).then((r: Json) => r.job, (err: unknown) => {
    say(`${person.handle}: the post was refused before it was sent (${(err as Error).message}); the cloud had already noticed the check`);
    return null;
  });
  if (!job) return;
  // The attempt ends when the worker reports it; a post refused before sending waits for the account (state QUEUED).
  const ended = await waitUntil(3 * 60_000, async () => {
    const j = await op.api('GET', `/v1/admin/jobs/${job.job_id}`);
    return j.last_completed_outcome || ['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'].includes(j.state) ? j : null;
  }, 1000);
  const after = await waitUntil(60_000, async () => {
    const a = (await op.api('GET', '/v1/admin/accounts')).find((x: Json) => x.external_handle === person.handle);
    return a && a.status !== 'READY' ? a : null;
  }, 2000);
  const jobText = !ended ? 'still running'
    : `attempt ${ended.last_completed_attempt ?? ended.attempt_no} ${ended.last_completed_outcome ?? ended.state}${ended.failure_reason ? ` (${ended.failure_reason})` : ''}, job now ${ended.state}${ended.state === 'QUEUED' ? ' (it waits until the account is signed in again)' : ''}`;
  const statusText = after ? `${after.status}${after.status_reason ? ` (${after.status_reason})` : ''}` : 'still READY';
  say(`${person.handle}: testmarket asks for a security check and signed the browser out. A post sent to it: job ${job.job_id} ${jobText}; account status ${statusText}`);
}

/** A second website for the dealership that does not answer: its sync fails, as it does when a dealer's site is down. */
async function websiteDown(op: Operator, state: StackState): Promise<void> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(p));
    }).on('error', reject);
  }); // a port nothing listens on
  const source = await op.api('POST', '/v1/admin/inventory/sources', {
    dealership_id: op.dealershipId,
    kind: 'website_structured',
    name: `${state.dealership_name} second lot (site down)`,
    base_url: `http://second-lot.ridgeline-demo-motors.test:${port}/`,
    authorization_note: 'DISCOVERY: a synthetic second website that does not answer, to show a failed inventory sync.',
    config: { minDelayMs: 250, maxPages: 20 },
  });
  const run = await op.api('POST', `/v1/admin/inventory/sources/${source.source_id}/run`, {});
  const done = await waitUntil(3 * 60_000, async () => {
    const r = await op.api('GET', `/v1/admin/inventory/runs/${run.run_id}`);
    return r.state === 'RUNNING' ? null : r;
  }, 1000);
  say(`second website (not answering): inventory sync ${run.run_id} ${done ? done.state : 'still running'}${done?.error_code ? ` (${done.error_code})` : ''}`);
}

/**
 * An inbox read that fails: the stack's fault proxy cuts off every inbox page load before it reaches testmarket, and
 * staff press "Check inbox now" for one salesperson. A read sends nothing, so the cloud hands it out again a few times
 * before it fails it. Then the fault is cleared and the next read goes through.
 */
async function inboxDown(op: Operator, state: StackState): Promise<void> {
  const handle = state.salespeople[2 % state.salespeople.length]!.handle;
  const account = (await op.api('GET', '/v1/admin/accounts')).find((a: Json) => a.external_handle === handle);
  if (!account) return say(`inbox failure: no account ${handle}`);
  const read = async (): Promise<Json | null> => {
    const asked = await op.api('POST', `/v1/admin/accounts/${account.account_id}/sync-inbox`, {});
    const jobId = asked.job?.job_id ?? asked.job_id;
    return waitUntil(3 * 60_000, async () => {
      const j = await op.api('GET', `/v1/admin/jobs/${jobId}`);
      return ['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'].includes(j.state) ? j : null;
    }, 1000);
  };
  await waitForQuiet(op, 'SYNC_INBOX', 60_000);
  await op.supervisor('/faults/drop-inbox', {});
  let failed: Json | null;
  try {
    failed = await read();
  } finally {
    await op.supervisor('/faults/clear', {});
  }
  const after = await read();
  say(
    `${handle}: the connection to testmarket was cut for each inbox page. "Check inbox now": job ${failed?.job_id ?? '?'} ` +
      `${failed ? `${failed.state} (${failed.failure_reason ?? 'no reason'}) after ${failed.attempt_no} attempts` : 'did not finish'}; ` +
      `after the fault was cleared: job ${after?.job_id ?? '?'} ${after?.state ?? 'did not finish'}`,
  );
}

async function waitForQuiet(op: Operator, kind: string | null, ms: number): Promise<void> {
  await sleep(1500);
  await waitUntil(ms, async () => {
    const jobs: Json[] = await op.api('GET', `/v1/admin/jobs?dealership_id=${op.dealershipId}`);
    return jobs.some((j) => (kind === null || j.kind === kind) && ['QUEUED', 'CLAIMED', 'SENDING'].includes(j.state)) ? null : true;
  }, 1000);
}

main().catch((err: unknown) => {
  if (err instanceof StepFailure) printFailure('discovery', err);
  else console.error(err);
  console.error(`[discovery] stopped; the stack log is ${supervisorLog}`);
  process.exit(1);
});
