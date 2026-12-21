import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProbeOutcome } from '../../src/cloud/inventory/extract/probe/index.js';
import {
  control,
  http,
  HttpFailure,
  printFailure,
  REPO,
  runNode,
  SITES,
  STAGING_CMD,
  StepFailure,
  TSX,
  waitUntil,
  type Json,
  type Ran,
  type SiteName,
  type StackState,
} from './lib.js';
import { remoteSignIn } from './signin.js';

// The onboarding drill: onboards one dealership on the staging stack, every step through the admin CLI
// (ops/tools/meta-lister-admin.mjs), the admin API, the worker CLI and the dashboard, as an operator would.
// Each step looks first and creates only what is missing, so running the drill again changes nothing and says so.
// STAGING ONLY, testmarket only.

export const STEPS = ['dealership', 'pair', 'accounts', 'signin', 'source', 'sync', 'plan', 'diagnostics'] as const;
export type Step = (typeof STEPS)[number];

const ADMIN_CLI = path.join(REPO, 'ops', 'tools', 'meta-lister-admin.mjs');
const ADMIN_CMD = 'node ops/tools/meta-lister-admin.mjs';
const WORKER = [...TSX, path.join(REPO, 'src', 'worker', 'main.ts')];
/** <dir>/drill.json: what the drill made that it cannot find again by name (the tenant; there is no tenant list route). */
const JOURNAL_FILE = 'drill.json';
const JOB_DONE = ['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'];

interface Outcome {
  changed: boolean;
  detail: string;
}

interface Journal {
  tenant_id?: string;
}

/** The failure for an admin CLI run that exited non-zero, by its exit code (see the usage in ops/tools/meta-lister-admin.mjs). */
export function cliFailure(what: string, args: string[], r: Ran, where: { dir: string; logsDir: string }): StepFailure {
  const said = `${what}: the admin CLI "${args[0]}" exited ${r.code}: ${r.stderr.trim().split('\n')[0]}`;
  const status = `${STAGING_CMD} status --dir "${where.dir}"`;
  const argId = args.includes('--id') ? args[args.indexOf('--id') + 1] : undefined;
  if (r.code === 2) {
    return new StepFailure(said, 'the staging tools gave the admin CLI arguments the admin CLI does not accept (a bug in scripts/staging)', 'report it with this output; this call changed nothing in the cloud');
  }
  if (r.code === 3) {
    return new StepFailure(
      said,
      'the worker did not finish the job in time',
      `${argId ? `wait longer: ${ADMIN_CMD} job --id ${argId} --wait; ` : ''}if the job stays queued the worker is offline: ${status}`,
    );
  }
  if (r.code === 4) {
    let job: Json = null;
    try {
      job = JSON.parse(r.stdout);
    } catch {
      // the CLI prints the job on stdout; without it the cause stays general
    }
    const id = job?.job_id ?? argId;
    return new StepFailure(
      said,
      job?.state ? `job ${job.job_id} ended ${job.state}, not VERIFIED${job.failure_reason ? ` (${job.failure_reason})` : ''}` : 'the job ended, but not VERIFIED',
      `read the job and its failure_reason: ${ADMIN_CMD} job --id ${id}; an UNKNOWN job is settled with "reconcile --id ${id}"`,
    );
  }
  return new StepFailure(said, 'the cloud refused the request or could not be reached', `${status}   (then the cloud log in ${where.logsDir})`);
}

/** The failure for a website the probe refused: no source row exists, and each hint says what staff could do instead. */
export function probeRefusal(siteUrl: string, outcome: Extract<ProbeOutcome, { result: 'UNSUPPORTED_SOURCE' }>): StepFailure {
  const hints = outcome.hints.map((h) => `${h.kind}: ${h.detail}`).join('; ');
  return new StepFailure(
    `the website probe refused ${siteUrl}: ${outcome.code}`,
    hints ? `${outcome.reason} (${hints})` : outcome.reason,
    `ask the dealership for its inventory feed or another page set${hints ? ', or have an engineer write the source config the hint names' : ''}, or keep its inventory manual; no source was created`,
  );
}

/** What the drill knows so far; each step fills in what later steps need, looking it up when an earlier step is skipped. */
export class Operator {
  token = '';
  dealershipId = '';
  deviceId = '';
  accounts: Json[] = [];
  sourceId = '';

  constructor(
    readonly state: StackState,
    readonly dir: string,
  ) {}

  /** The admin CLI, with the cloud address and token in its environment (never on the command line). */
  async cli(args: string[], what: string): Promise<Json> {
    const r = await runNode([ADMIN_CLI, ...args], { META_LISTER_CLOUD_URL: this.state.cloud_url, META_LISTER_ADMIN_TOKEN: this.token });
    if (r.code !== 0) throw cliFailure(what, args, r, { dir: this.dir, logsDir: this.state.logs_dir });
    return JSON.parse(r.stdout) as Json;
  }

  journal(): Journal {
    const file = path.join(this.dir, JOURNAL_FILE);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Journal) : {};
  }

  saveJournal(journal: Journal): void {
    writeFileSync(path.join(this.dir, JOURNAL_FILE), JSON.stringify(journal, null, 2), { mode: 0o600 });
  }

  /** The CREATE_LISTING jobs of this dealership's staging accounts. */
  async createJobs(): Promise<Json[]> {
    const ids = new Set(this.accounts.map((a: Json) => a.account_id));
    return (await this.api('GET', '/v1/admin/jobs')).filter((j: Json) => j.kind === 'CREATE_LISTING' && ids.has(j.account_id));
  }

  /** The admin API directly, for lookups the CLI prints only in part. */
  async api(method: string, p: string, body?: unknown): Promise<Json> {
    try {
      return await http(this.state.cloud_url + p, { method, headers: { authorization: `Bearer ${this.token}` }, body });
    } catch (err) {
      if (!(err instanceof HttpFailure)) throw err;
      throw new StepFailure(
        err.message,
        err.status === 0 ? 'the staging cloud is not running' : err.status === 401 ? 'the admin token expired' : 'the cloud refused the request',
        err.status === 0 ? `${STAGING_CMD} status --dir "${this.dir}"` : 'run the drill again',
      );
    }
  }

  supervisor(p: string, body?: unknown): Promise<Json> {
    return control(this.state.control_url, this.state.control_token, p, body);
  }

  cloudControl(p: string, body?: unknown): Promise<Json> {
    return control(this.state.cloud_control_url, this.state.cloud_control_token, p, body);
  }

  async login(): Promise<void> {
    const fromEnv = process.env['META_LISTER_ADMIN_PASSWORD'];
    const r = await runNode([ADMIN_CLI, 'login', '--email', this.state.admin_email], {
      META_LISTER_CLOUD_URL: this.state.cloud_url,
      META_LISTER_ADMIN_PASSWORD: fromEnv || this.state.admin_password,
    });
    if (r.code !== 0) {
      const refused = / 401 /.test(r.stderr);
      throw new StepFailure(
        `staff sign-in to ${this.state.cloud_url} as ${this.state.admin_email} failed: ${r.stderr.trim().split('\n')[0]}`,
        refused
          ? `wrong admin password${fromEnv ? ' (META_LISTER_ADMIN_PASSWORD is set and does not match the staging admin)' : ''}`
          : 'the staging cloud is not answering',
        refused ? 'unset META_LISTER_ADMIN_PASSWORD (the drill then uses the staging admin from stack.json) and run the drill again' : `${STAGING_CMD} status --dir "${this.dir}"`,
      );
    }
    this.token = r.stdout.trim();
  }

  async dealership(): Promise<Json> {
    const found = (await this.cli(['dealerships'], 'listing dealerships')).find((d: Json) => d.name === this.state.dealership_name);
    if (found) this.dealershipId = found.dealership_id;
    return found;
  }

  async needDealership(): Promise<void> {
    if (this.dealershipId || (await this.dealership())) return;
    throw new StepFailure(`dealership "${this.state.dealership_name}" does not exist`, 'the dealership step has not run', `${STAGING_CMD} drill --dir "${this.dir}"`);
  }

  identity(): Json | null {
    const file = path.join(this.state.worker_dir, 'identity.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  }

  async needDevice(): Promise<void> {
    await this.needDealership();
    if (this.deviceId) return;
    const id = this.identity();
    if (!id) throw new StepFailure('the staging worker is not paired', 'the pair step has not run', `${STAGING_CMD} drill --dir "${this.dir}" --steps pair`);
    this.deviceId = id.device_id;
  }

  async loadAccounts(): Promise<Json[]> {
    const rows = (await this.api('GET', '/v1/admin/accounts')).filter((a: Json) => a.device_id === this.deviceId);
    this.accounts = this.state.salespeople.map((p) => rows.find((a: Json) => a.external_handle === p.handle)).filter(Boolean);
    return this.accounts;
  }

  async needAccounts(): Promise<void> {
    await this.needDevice();
    if ((await this.loadAccounts()).length === this.state.salespeople.length) return;
    throw new StepFailure('the salesperson accounts do not exist yet', 'the accounts step has not run', `${STAGING_CMD} drill --dir "${this.dir}" --steps accounts`);
  }

  async needSource(): Promise<void> {
    await this.needDealership();
    if (this.sourceId) return;
    const source = (await this.api('GET', `/v1/admin/inventory/sources?dealership_id=${this.dealershipId}`))[0];
    if (!source) throw new StepFailure('the dealership has no website source', 'the source step has not run', `${STAGING_CMD} drill --dir "${this.dir}" --steps source`);
    this.sourceId = source.source_id;
  }

  /** Waits until the worker has been heard from after `since` (a heartbeat or a poll). */
  async workerSeen(since: number, timeoutMs = 60_000): Promise<boolean> {
    const seen = await waitUntil(timeoutMs, async () => {
      const device = (await this.api('GET', '/v1/admin/devices')).find((d: Json) => d.device_id === this.deviceId);
      return device?.last_seen_at && Date.parse(device.last_seen_at) > since ? device : null;
    }, 500);
    return seen !== null;
  }
}

type StepFn = (op: Operator, opts: { site: SiteName }) => Promise<Outcome>;

const steps: Record<Step, StepFn> = {
  async dealership(op) {
    const found = await op.dealership();
    if (found) return { changed: false, detail: `"${found.name}" exists (${found.dealership_id}, tenant ${found.tenant_id})` };
    // The tenant first, kept in drill.json at once: if the dealership call then fails, the next run adds the dealership
    // to this tenant instead of making another one (the admin API has no tenant list to find it by name).
    const journal = op.journal();
    const reused = Boolean(journal.tenant_id);
    if (!journal.tenant_id) {
      journal.tenant_id = (await op.api('POST', '/v1/admin/tenants', { name: op.state.tenant_name })).tenant_id as string;
      op.saveJournal(journal);
    }
    const tenantId = journal.tenant_id;
    let made: Json;
    try {
      if (process.env['STAGING_DRILL_FAULT'] === 'dealership-call') {
        // Only test/e2e.onboarding.test.ts sets this: the dealership call fails after the tenant was made.
        throw new StepFailure('the dealership call was cut off (STAGING_DRILL_FAULT=dealership-call)', 'a fault injected by the onboarding e2e test', 'run the drill again');
      }
      made = await op.cli(['add-dealership', '--tenant-id', tenantId, '--dealership', op.state.dealership_name, '--timezone', 'America/Edmonton'], 'creating the dealership');
    } catch (err) {
      if (!(err instanceof StepFailure)) throw err;
      throw new StepFailure(
        `${err.what}; tenant ${tenantId} exists without the dealership`,
        err.cause,
        `${err.next}; then ${STAGING_CMD} drill --dir "${op.dir}" --steps dealership   (it adds the dealership to tenant ${tenantId}, kept in ${JOURNAL_FILE}, and makes no second tenant)`,
        err.exitCode,
      );
    }
    op.dealershipId = made.dealership_id;
    return { changed: true, detail: `${reused ? `reused tenant ${tenantId}` : `tenant ${tenantId} created`}, dealership "${made.name}" (${made.dealership_id})` };
  },

  async pair(op) {
    await op.needDealership();
    let changed = false;
    let detail: string;
    const id = op.identity();
    if (id) {
      if (id.dealership_id !== op.dealershipId) {
        throw new StepFailure(
          `the staging worker is paired to dealership ${id.dealership_id}, not ${op.dealershipId}`,
          'the worker folder belongs to an earlier stack',
          `start a fresh stack: ${STAGING_CMD} up --dir <new empty folder>`,
        );
      }
      const device = (await op.api('GET', '/v1/admin/devices')).find((d: Json) => d.device_id === id.device_id);
      if (!device || device.status !== 'ACTIVE') {
        throw new StepFailure(
          `the worker's device ${id.device_id} is ${device ? device.status : 'unknown to the cloud'}`,
          'it was revoked, or the cloud data was replaced',
          `start a fresh stack: ${STAGING_CMD} up --dir <new empty folder>   (a real box: revoke it and pair again with a new code)`,
        );
      }
      op.deviceId = id.device_id;
      detail = `device ${id.device_id} is paired and ACTIVE`;
    } else {
      const { code } = await op.cli(['pairing-code', '--dealership', op.dealershipId, '--device-name', op.state.device_name], 'creating a pairing code');
      const r = await runNode([...WORKER, 'pair', '--cloud', op.state.cloud_url, '--code', code, '--data-dir', op.state.worker_dir, '--name', op.state.device_name]);
      if (r.code !== 0) {
        throw new StepFailure(
          `the worker refused to pair: ${(r.stderr || r.stdout).trim().split('\n').pop()}`,
          'the one-time code expired or was used, or the cloud is not reachable from the worker',
          `${STAGING_CMD} drill --dir "${op.dir}" --steps pair   (a new code is made each run)`,
        );
      }
      op.deviceId = op.identity()!.device_id;
      changed = true;
      detail = `paired with a one-time code as device ${op.deviceId}`;
    }
    const since = Date.now();
    const started = await op.supervisor('/worker/start', {});
    if (started.started) changed = true;
    if (!(await op.workerSeen(since - 5000))) {
      throw new StepFailure(
        'the worker process does not reach the cloud',
        'it crashed on start, or it cannot authenticate with its device key',
        `read the newest worker log in ${op.state.logs_dir}`,
      );
    }
    return { changed, detail: `${detail}; worker ${started.started ? 'started' : 'already running'} (pid ${started.pid}) and online` };
  },

  async accounts(op) {
    await op.needDevice();
    let made = 0;
    for (const person of op.state.salespeople) {
      // The salesperson's own testmarket login. On a real dealership this is the person's existing account.
      try {
        await http(`${op.state.testmarket_url}/__control/users`, {
          headers: { 'x-control-token': op.state.testmarket_control_token },
          body: { username: person.handle, password: person.password, displayName: person.name },
        });
        made++;
      } catch (err) {
        if (!(err instanceof HttpFailure && err.status === 409)) {
          throw new StepFailure(`testmarket refused the user ${person.handle}: ${(err as Error).message}`, 'testmarket stopped', `${STAGING_CMD} status --dir "${op.dir}"`);
        }
      }
    }
    const have = await op.loadAccounts();
    for (const person of op.state.salespeople) {
      if (have.some((a: Json) => a.external_handle === person.handle)) continue;
      await op.cli(['add-account', '--device', op.deviceId, '--name', person.name, '--base-url', op.state.marketplace_url, '--handle', person.handle], `adding the account ${person.handle}`);
      made++;
    }
    const rows = await op.loadAccounts();
    return { changed: made > 0, detail: rows.map((a: Json) => `${a.external_handle}=${a.status}`).join(', ') };
  },

  async signin(op) {
    await op.needAccounts();
    const signedIn: string[] = [];
    for (const account of op.accounts) {
      if (account.status === 'READY') continue;
      const person = op.state.salespeople.find((p) => p.handle === account.external_handle)!;
      try {
        await remoteSignIn({
          cloudUrl: op.state.cloud_url,
          testmarketUrl: op.state.testmarket_url,
          staffEmail: op.state.admin_email,
          staffPassword: process.env['META_LISTER_ADMIN_PASSWORD'] || op.state.admin_password,
          accountId: account.account_id,
          username: person.handle,
          password: person.password,
        });
      } catch (err) {
        if (err instanceof StepFailure) throw err;
        throw new StepFailure(
          `remote sign-in for ${person.handle} did not complete: ${(err as Error).message}`,
          'the worker could not open the account browser (Chromium missing or the profile is locked), or the screen stream dropped',
          `read the newest worker log in ${op.state.logs_dir}, then run the drill again (the sign-in starts over)`,
        );
      }
      signedIn.push(person.handle);
    }
    const ready = await waitUntil(30_000, async () => {
      const rows = await op.loadAccounts();
      return rows.every((a: Json) => a.status === 'READY') ? rows : null;
    });
    if (!ready) {
      throw new StepFailure(
        `accounts are not READY: ${op.accounts.map((a: Json) => `${a.external_handle}=${a.status}`).join(', ')}`,
        'the sign-in finished but the cloud did not mark the account ready',
        `check the account in the dashboard: ${op.state.cloud_url}/admin/accounts`,
      );
    }
    return { changed: signedIn.length > 0, detail: signedIn.length ? `signed in through the dashboard: ${signedIn.join(', ')}` : 'all accounts are READY' };
  },

  async source(op, { site }) {
    await op.needDealership();
    const siteUrl = op.state.sites[site];
    const sources = await op.api('GET', `/v1/admin/inventory/sources?dealership_id=${op.dealershipId}`);
    const same = sources.find((s: Json) => s.base_url === siteUrl);
    if (same) {
      op.sourceId = same.source_id;
      return { changed: false, detail: `source ${same.source_id} for ${siteUrl} exists` };
    }
    // Probe first: a site the extractor cannot read is refused here, before any source row exists.
    const probe = await op.cloudControl('/probe', { site_url: siteUrl });
    if (probe.outcome.result !== 'SUPPORTED') throw probeRefusal(siteUrl, probe.outcome);
    if (sources.length > 0) {
      throw new StepFailure(
        `the dealership already has a website source (${sources[0].base_url})`,
        'the staging drill keeps one website per dealership',
        'use the existing source, or start a fresh stack to try another site',
      );
    }
    const created = await op.api('POST', '/v1/admin/inventory/sources', {
      dealership_id: op.dealershipId,
      kind: 'website_structured',
      name: `${op.state.dealership_name} website`,
      base_url: siteUrl,
      authorization_note: 'STAGING fixture site served by scripts/staging (test/fixtures/dealer-sites); no real dealership website is read.',
      config: { minDelayMs: 250 },
    });
    op.sourceId = created.source_id;
    return { changed: true, detail: `probe ${probe.outcome.kind}; source ${created.source_id} created for ${siteUrl}` };
  },

  async sync(op) {
    await op.needSource();
    const runs = await op.api('GET', `/v1/admin/inventory/runs?source_id=${op.sourceId}`);
    const good = runs.find((r: Json) => r.state === 'SUCCEEDED');
    if (good) return { changed: false, detail: `run ${good.run_id} SUCCEEDED (${vehicleCounts(good)})` };
    let runId: string;
    const running = runs.find((r: Json) => r.state === 'RUNNING');
    if (running) runId = running.run_id;
    else runId = (await op.api('POST', `/v1/admin/inventory/sources/${op.sourceId}/run`, {})).run_id;
    const done = await waitUntil(120_000, async () => {
      const run = await op.api('GET', `/v1/admin/inventory/runs/${runId}`);
      return run.state === 'RUNNING' ? null : run;
    }, 500);
    if (!done) throw new StepFailure(`sync run ${runId} is still RUNNING after 120 s`, 'the website answers slowly or the sync scheduler stopped', `look at the cloud log in ${op.state.logs_dir}`);
    if (done.state !== 'SUCCEEDED') {
      throw new StepFailure(
        `sync run ${runId} ended ${done.state}${done.error_code ? ` (${done.error_code})` : ''}`,
        'the website changed shape, blocked us, or some pages failed',
        `read the run: GET ${op.state.cloud_url}/v1/admin/inventory/runs/${runId}; fix the source, then run the drill again`,
      );
    }
    return { changed: true, detail: `run ${runId} SUCCEEDED (${vehicleCounts(done)})` };
  },

  async plan(op) {
    await op.needAccounts();
    // A planning pass records (settles) the plans whose job has finished and queues CREATE_LISTING jobs; the worker
    // posts those on testmarket. The step waits for every job, then passes again, until a pass changes nothing: so
    // this run records its own finished plans, and the next run has nothing left to do and says UNCHANGED.
    const total = { queued: 0, closed: 0, cancelled: 0, settled: 0 };
    let plan: Json = null;
    let creates: Json[] = [];
    for (let pass = 1; ; pass++) {
      plan = await op.cloudControl('/plan', { dealership_id: op.dealershipId });
      const moved = plan.queued.length + plan.closed.length + plan.cancelledJobs.length + plan.settled.length;
      total.queued += plan.queued.length;
      total.closed += plan.closed.length;
      total.cancelled += plan.cancelledJobs.length;
      total.settled += plan.settled.length;
      creates = await op.createJobs();
      const inFlight = creates.some((j: Json) => !JOB_DONE.includes(j.state));
      if (moved === 0 && !inFlight) break;
      if (inFlight) {
        const finished = await waitUntil(180_000, async () => {
          creates = await op.createJobs();
          return creates.every((j: Json) => JOB_DONE.includes(j.state)) ? creates : null;
        }, 1000);
        if (!finished) throw new StepFailure(`${creates.filter((j) => !JOB_DONE.includes(j.state)).length} listing jobs are still in progress after 180 s`, 'the worker is offline or slow', `${STAGING_CMD} status --dir "${op.dir}"`);
      }
      if (pass === 5) break; // a planner that keeps changing things: report what it did rather than loop
    }
    const changed = total.queued + total.closed + total.cancelled + total.settled > 0;
    const bad = creates.filter((j) => j.state === 'FAILED' || j.state === 'UNKNOWN');
    if (bad.length > 0) {
      throw new StepFailure(
        `${bad.length} listing job(s) ended ${bad.map((j) => `${j.state} (${j.failure_reason})`).join(', ')}`,
        'testmarket refused the listing, or the worker lost the answer',
        `see the job: node ops/tools/meta-lister-admin.mjs job --id ${bad[0].job_id}; an UNKNOWN job is settled with "reconcile --id ${bad[0].job_id}"`,
      );
    }
    const verified = creates.filter((j) => j.state === 'VERIFIED').length;
    const why = [...new Set(Object.values(plan.hold_reasons as Record<string, string[]>).flat())];
    const held = plan.held.length ? `${plan.held.length} held (${why.join(', ') || 'see the plan'})` : '0 held';
    const skipped = plan.skipped.length ? `, ${plan.skipped.length} skipped (${[...new Set(plan.skipped.map((s: Json) => s.reason))].join(', ')})` : '';
    return { changed, detail: `${total.queued} queued, ${held}${skipped}; ${verified} listings VERIFIED on testmarket; ${total.settled} finished plans recorded` };
  },

  async diagnostics(op) {
    await op.needDealership();
    const bundle = await op.cli(['diagnose', '--dealership', op.dealershipId], 'reading the diagnostics bundle');
    console.log(JSON.stringify(bundle, null, 2));
    return { changed: false, detail: 'bundle printed above (no secrets in it)' };
  },
};

function vehicleCounts(run: Json): string {
  const counts = (run.counts ?? {}) as Record<string, unknown>;
  const parts = Object.entries(counts).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`);
  return parts.length ? parts.join(', ') : 'no counts recorded';
}

export function parseSteps(raw: string | undefined): Step[] {
  if (!raw) return [...STEPS];
  const names = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(STEPS as readonly string[]).includes(n));
  if (unknown.length > 0 || names.length === 0) {
    throw new StepFailure(`unknown drill step "${unknown.join(', ') || raw}"`, 'a typo in --steps', `use any of: ${STEPS.join(', ')} (comma separated), or leave --steps out to run them all`, 2);
  }
  return STEPS.filter((s) => names.includes(s));
}

export function parseSite(raw: string | undefined): SiteName {
  const site = (raw ?? 'ridgeline') as SiteName;
  if (!Object.hasOwn(SITES, site)) {
    throw new StepFailure(`unknown fixture site "${raw}"`, 'a typo in --site', `use one of: ${Object.keys(SITES).join(', ')}`, 2);
  }
  return site;
}

/** Runs the chosen steps in order and returns the exit code. Output is plain text for a person. */
export async function drill(state: StackState, dir: string, chosen: Step[], site: SiteName): Promise<number> {
  console.log(`Onboarding drill on the staging stack in ${dir} (STAGING, testmarket only; no real machine, Facebook or dealer website)`);
  const op = new Operator(state, dir);
  try {
    await op.login();
  } catch (err) {
    if (!(err instanceof StepFailure)) throw err;
    printFailure('login', err);
    return err.exitCode;
  }
  let changed = 0;
  for (const name of chosen) {
    const index = STEPS.indexOf(name) + 1;
    try {
      const r = await steps[name](op, { site });
      if (r.changed) changed++;
      console.log(`[${index}/${STEPS.length}] ${name.padEnd(11)} ${r.changed ? 'DONE     ' : 'UNCHANGED'} ${r.detail}`);
    } catch (err) {
      const failure = err instanceof StepFailure ? err : new StepFailure(`${name}: ${(err as Error).message}`, 'an unexpected error (a bug in the staging tools or the product)', `read the logs in ${state.logs_dir} and report it`);
      printFailure(`[${index}/${STEPS.length}] ${name}`, failure);
      return failure.exitCode;
    }
  }
  console.log(
    changed === 0
      ? `Drill finished: nothing changed (all ${chosen.length} steps were already done). Results are testmarket only.`
      : `Drill finished: ${changed} of ${chosen.length} steps changed something. Results are testmarket only.`,
  );
  return 0;
}
