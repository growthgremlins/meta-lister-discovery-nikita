import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, release, tmpdir, type } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/cloud/db/db.js';
import { SCHEDULED_INBOX_KEY_PREFIX } from '../src/cloud/services/jobs.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { DashboardViewer } from './helpers/dashboard.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { createFaultProxy, type FaultProxy } from './helpers/fault-proxy.js';
import { scanForSecrets } from './helpers/secret-scan.js';
import { sleep } from './helpers/stack.js';
import { startFakeGhl, type FakeGhl } from './tools/fake-ghl.js';
import { configOf, e2eLocations, LOC_A, LOC_B, staffCall, staffLogin, TOKEN_A, TOKEN_B, type HttpAnswer } from './tools/ghl-e2e.js';
import { DashboardSession, remoteSignIn } from './tools/pilot-rehearsal-dashboard.js';
import { COMMIT_EVIDENCE_SETTING, commitEvidenceRequested, GATES, gitInfo, refreshCommittedEvidence, RehearsalEvidence, releaseStyleIds, trackedChanges, trackedState, type Versions } from './tools/pilot-rehearsal-evidence.js';
import { adminCli, buildDist, cloudEnv, pairWorker, startCloud, startTestmarket, startWorker, type CliResult, type CloudSettings, type Proc } from './tools/pilot-rehearsal-procs.js';

/**
 * The pilot rehearsal (task e2e-2). REHEARSAL, TESTMARKET, SIMULATED GHL: one continuous run of the pilot flow against
 * the COMPILED programs (npm run build; dist/cloud, dist/worker and dist/testmarket as separate processes), driven
 * only the way an operator drives them: the admin HTTP API, the dashboard (with its CSRF token) and the admin CLI
 * (ops/tools/meta-lister-admin.mjs). The database is opened only at the end, read only, for the evidence.
 *
 * Nothing here talks to the real GHL, to Facebook, to the pilot cloud, to the G10 or to cloudhost. The buyers,
 * contacts and dealerships are synthetic. docs/ops/PILOT_REHEARSAL.md says what each gate proves and does not prove.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const RIDGELINE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const SITE_HOST = 'www.ridgeline-motors.test';
const CONTACT = 'https://dreidas.example/inventory-bot';
const NOTE = 'General manager approved reading our own public inventory pages (synthetic rehearsal dealership)';
const TZ = 'America/Chicago';
const LABEL = 'REHEARSAL, TESTMARKET, SIMULATED GHL';
const APPROVAL = 'operator approval (REHEARSAL)';
const DOC = path.resolve('docs/ops/PILOT_REHEARSAL.md');
// The committed evidence folder: replaced only on an operator's explicit refresh (META_LISTER_REHEARSAL_COMMIT_EVIDENCE=1).
const COMMITTED_REL = '00_COMMAND_CENTER/evidence/pilot-rehearsal-testmarket/';
const COMMITTED = path.resolve(COMMITTED_REL);
const V = {
  outback: '/inventory/used-2019-subaru-outback-2-5i-premium-4S4BSANC6K3212345/',
  cx5: '/inventory/used-2021-mazda-cx-5-touring-JM3KFBCM1M0412345/',
};
const VIN = { outback: '4S4BSANC6K3212345', cx5: 'JM3KFBCM1M0412345', equinox: '2GNAXUEV0L6123456', crv: '7FARW2H5XLE012345' };
const ALL_VINS = Object.values(VIN).sort();
const SITEMAPS = ['/sitemaps/inventory.xml', '/sitemaps/pages.xml'];
const LIVE_JOB = ['QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN'];

// Synthetic people and secrets of this run (all random or fixture values; collected for the secret scan).
const secret = (n = 18) => randomBytes(n).toString('base64url');
const PLATFORM = { email: 'ops@rehearsal.test', password: `pw-${secret()}` };
const ADMIN_A = { email: 'admin-a@rehearsal.test', password: `pw-${secret()}` };
const ADMIN_B = { email: 'admin-b@rehearsal.test', password: `pw-${secret()}` };
const SELLER_A = { username: 'riley.rehearsal', password: `tm-${secret()}`, displayName: 'Riley (TESTMARKET)' };
const SELLER_B = { username: 'blake.rehearsal', password: `tm-${secret()}`, displayName: 'Blake (TESTMARKET)' };
const CONTROL_TOKEN = `ctl-${secret()}`;
const GHL_KEY = randomBytes(32).toString('base64');
const BUYERS = {
  main: { name: 'Synthetic Buyer Rehearsal One', body: 'Hi, is the 2019 Outback still available? (synthetic rehearsal inquiry)', email: 'synthetic-one@example.com' },
  second: { name: 'Synthetic Buyer Rehearsal Two', body: 'Is the CR-V available for a test drive? (synthetic rehearsal inquiry)', email: 'synthetic-two@example.com' },
};
const known: string[] = [PLATFORM.password, ADMIN_A.password, ADMIN_B.password, SELLER_A.password, SELLER_B.password, CONTROL_TOKEN, GHL_KEY, TOKEN_A, TOKEN_B];

const ev = new RehearsalEvidence('pilot-rehearsal');
let root = '';
let cloudDir = '';
let cloudPort = 0;
let settings: CloudSettings;
let cloud: Proc | null = null;
let cloudRuns = 0;
let testmarket: Proc | null = null;
let proxy: FaultProxy | null = null;
let site: DealerSite | null = null;
let fake: FakeGhl | null = null;
const workers: Record<string, Proc> = {};
let platformToken = '';
let tokenA = '';
let tokenB = '';
let dash: DashboardSession | null = null;
let distFresh = '';
// Ids the gates hand to each other.
const ids: Record<string, string> = {};
const leads: Record<string, string> = {};
const threads: Record<string, string> = {};
// manualSyncs: every inbox sync this test asks for by hand (the admin CLI sync-inbox, and R05's refused admin API
// try as the other tenant), counted where it is asked for.
// r04: the lost GHL acknowledgement and the reads that settled it, from the fake GHL's request log.
// healthPage: the HTTP status of the dashboard's System health page (/admin/health, obs-1), from the screenshot step.
const seen: { createJobs: string[]; plansApproved: number; runs: string[]; restartJob?: string; slot?: string; manualSyncs: number; r04?: Json; healthPage?: number } = { createJobs: [], plansApproved: 0, runs: [], manualSyncs: 0 };
// The tracked files' git status before the run, to prove a default run changes none of them.
let trackedBefore: Record<string, string> | null = null;

const cloudUrl = () => cloud!.url;
const api = (token: string, method: string, p: string, body?: unknown): Promise<HttpAnswer> => staffCall(cloudUrl(), token, method, p, body);
const asA = (method: string, p: string, body?: unknown) => api(tokenA, method, p, body);
const asOps = (method: string, p: string, body?: unknown) => api(platformToken, method, p, body);
const dA = () => `/v1/admin/ghl/dealerships/${ids['dealerA']}`;
const cli = (token: string, args: string[]): Promise<CliResult> => adminCli(cloudUrl(), token, args);
/** An inbox sync asked for by hand (admin CLI sync-inbox). Every one is counted, accepted or refused. */
const syncInboxByHand = (token: string, accountId: string, extra: string[] = []): Promise<CliResult> => {
  seen.manualSyncs++;
  return cli(token, ['sync-inbox', '--account', accountId, ...extra]);
};

async function ok(r: Promise<HttpAnswer> | HttpAnswer, what: string, want: number[] = [200, 201]): Promise<Json> {
  const a = await r;
  if (!want.includes(a.status)) throw new Error(`${what}: HTTP ${a.status} ${JSON.stringify(a.json).slice(0, 300)}`);
  return a.json;
}

function cliOk(r: CliResult, what: string): Json {
  if (r.code !== 0) throw new Error(`${what}: admin CLI exit ${r.code}: ${r.stderr.trim().slice(0, 400)}`);
  return r.json;
}

async function poll<T>(what: string, probe: () => Promise<T | null | undefined | false>, ms: number, every = 500): Promise<T> {
  const until = Date.now() + ms;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (err) {
      if ((err as { final?: boolean }).final) throw err; // an end state that will not change: no point waiting
      last = err;
    }
    if (Date.now() > until) throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}${last ? ` (last error: ${String(last).slice(0, 200)})` : ''}`);
    await sleep(every);
  }
}

/** Runs one gate: PASS with its real counts, or FAIL with the error (the test fails too). */
async function gate(id: string, needs: string[], fn: () => Promise<Record<string, unknown>>): Promise<void> {
  const missing = needs.filter((n) => ev.state(n) !== 'PASS');
  if (missing.length > 0) {
    ev.record(`gate.${id}.not-run`, { because: missing });
    throw new Error(`${id} NOT RUN: it needs ${missing.join(', ')} to pass first`);
  }
  const started = Date.now();
  try {
    const counts = await fn();
    ev.pass(id, counts, Date.now() - started);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ev.fail(id, message.split('\n')[0]!, {}, Date.now() - started);
    throw err;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

async function control(p: string, body: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(testmarket!.url + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-control-token': CONTROL_TOKEN }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

interface Truth {
  users: { userId: string; username: string }[];
  listings: { listingId: string; ownerUserId: string; status: string; price: number; mileage: number; vin: string; photoIds: string[] }[];
  photos: { photoId: string; sha256: string }[];
}

async function oracle(): Promise<Truth> {
  const res = await fetch(`${testmarket!.url}/__control/state`, { headers: { 'x-control-token': CONTROL_TOKEN } });
  if (!res.ok) throw new Error(`testmarket state: HTTP ${res.status}`);
  return (await res.json()) as Truth;
}

const sellerListings = (t: Truth, username: string) => {
  const owner = t.users.find((u) => u.username === username)?.userId;
  return t.listings.filter((l) => l.ownerUserId === owner);
};

/** Ids and states of a tenant's jobs (the admin API, tenant-filtered). */
const jobsOf = async (token: string, accountId?: string): Promise<Json[]> => ok(api(token, 'GET', `/v1/admin/jobs${accountId ? `?account_id=${accountId}` : ''}`), 'jobs');
const job = (jobId: string): Promise<Json> => ok(asA('GET', `/v1/admin/jobs/${jobId}`), `job ${jobId}`);

async function waitJob(jobId: string, states: string[], ms: number): Promise<Json> {
  return poll(`job ${jobId} in ${states.join('/')}`, async () => {
    const j = await job(jobId);
    if (['FAILED', 'CANCELLED'].includes(j.state) && !states.includes(j.state)) throw Object.assign(new Error(`job ${jobId} ended ${j.state} (${j.failure_reason})`), { final: true });
    return states.includes(j.state) ? j : null;
  }, ms);
}

/** The vehicles of dealership A by VIN (admin API). */
async function vehiclesByVin(): Promise<Record<string, Json>> {
  const all: Json[] = await ok(asA('GET', '/v1/admin/vehicles'), 'vehicles');
  return Object.fromEntries(all.filter((v) => v.dealership_id === ids['dealerA']).map((v) => [v.vin, v]));
}

async function diagnose(token: string, dealershipId: string): Promise<Json> {
  return cliOk(await cli(token, ['diagnose', '--dealership', dealershipId]), 'diagnose');
}

/** A dashboard sign-in. The session cookie's value (a staff session token) joins the secrets the scan looks for. */
async function dashboardSignIn(who: { email: string; password: string }): Promise<DashboardSession> {
  const session = await DashboardSession.signIn(cloudUrl(), who.email, who.password);
  for (const c of session.cookie.split('; ')) known.push(c.slice(c.indexOf('=') + 1));
  return session;
}

/** The plan ids that still show an approve form on the dealership's plans page. */
async function approvablePlans(dealershipId: string): Promise<string[]> {
  const page = await dash!.page(`/admin/plans?dealership=${dealershipId}`);
  if (page.status !== 200) throw new Error(`plans page: HTTP ${page.status}`);
  return [...new Set([...page.html.matchAll(/\/admin\/plans\/([^/"]+)\/approve"/g)].map((m) => m[1]!).filter((id) => id !== 'dealership'))];
}

function fixtureFile(pagePath: string): string {
  const rel = pagePath.endsWith('/') ? path.join(pagePath, 'index.html') : pagePath;
  return readFileSync(path.join(RIDGELINE, 'site', rel), 'utf8');
}

async function runSource(token: string, sourceId: string, label: string): Promise<Json> {
  const started = await ok(api(token, 'POST', `/v1/admin/inventory/sources/${sourceId}/run`, {}), 'run now', [202]);
  const run = await poll(`inventory run ${started.run_id} done`, async () => {
    const r = await ok(api(token, 'GET', `/v1/admin/inventory/runs/${started.run_id}`), 'run');
    return ['RUNNING', 'QUEUED', 'PENDING'].includes(r.state) ? null : r;
  }, 120_000);
  seen.runs.push(run.run_id);
  ev.record(`inventory.run.${label}`, { run_id: run.run_id, state: run.state, complete: run.complete, counts: run.counts, error_code: run.error_code, via: 'admin API run now' });
  return run;
}

async function startCloudProc(label: string): Promise<void> {
  cloudRuns++;
  cloud = await startCloud(cloudEnv(settings), path.join(ev.dir, `cloud-${cloudRuns}-${label}.log`));
  ev.record('process.cloud.started', { run: cloudRuns, label, url: cloud.url, pid: cloud.child.pid, entry: 'test/tools/pilot-rehearsal-cloud-entry.mjs -> dist/cloud/main.js' });
}

/** The lead of a testmarket thread, from the admin API (ids only go to the evidence). */
async function leadOfThread(token: string, threadId: string): Promise<Json | null> {
  const all: Json[] = await ok(api(token, 'GET', '/v1/admin/leads'), 'leads');
  const found = all.filter((l) => l.external_thread_id === threadId);
  if (found.length > 1) throw new Error(`thread ${threadId} has ${found.length} leads`);
  return found[0] ?? null;
}

const e22Applied = (loc: string) => fake!.requests.filter((r) => r.endpoint === 'E-22' && r.applied && r.tokenLocation === loc).length;

beforeAll(async () => {
  // 0. What git says about the tracked files before anything runs (compared again at the very end).
  trackedBefore = trackedState();
  ev.record('tracked-files.before', { changed_tracked_files: Object.keys(trackedBefore).length, commit_evidence: commitEvidenceRequested() });

  // 1. The compiled programs, built from this tree (npm run build is tsc -p tsconfig.build.json).
  const built = await buildDist();
  distFresh = `npm run build (tsc -p tsconfig.build.json) took ${Math.round(built.ms / 1000)} s`;
  ev.record('build', { ms: built.ms, output: built.output.slice(0, 2000) });

  root = mkdtempSync(path.join(tmpdir(), 'meta-lister-rehearsal-'));
  cloudDir = path.join(root, 'cloud');
  mkdirSync(cloudDir, { recursive: true });
  const keyFile = path.join(root, 'ghl.key');
  writeFileSync(keyFile, `${GHL_KEY}\n`);

  // 2. The fake GHL (in this process, on loopback) and the fixture dealer website.
  fake = await startFakeGhl({ locations: e2eLocations(), burstMax: 100_000 });
  site = await serveDealerSite(RIDGELINE, { host: SITE_HOST });
  for (let i = 1; i <= 9; i++) for (let n = 1; n <= 9; n++) site.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, `synthetic photo RM100${i}/${n}`, 'image/jpeg');

  // 3. Testmarket (dist) behind the fault proxy.
  testmarket = await startTestmarket(CONTROL_TOKEN, await freePort(), path.join(ev.dir, 'testmarket.log'));
  proxy = await createFaultProxy(testmarket.url);

  // 4. The cloud (dist) with the pilot settings switched on through its environment.
  cloudPort = await freePort();
  settings = {
    dataDir: cloudDir,
    port: cloudPort,
    adminEmail: PLATFORM.email,
    adminPassword: PLATFORM.password,
    ghlKeyFile: keyFile,
    ghlSimulatorUrl: fake.url,
    fixtureHosts: [SITE_HOST],
    contactUrl: CONTACT,
    inboxSyncMinutes: 1,
  };
  await startCloudProc('first-start');
  platformToken = await staffLogin(cloudUrl(), PLATFORM.email, PLATFORM.password);
  known.push(platformToken);
  ev.record('topology', {
    label: LABEL,
    cloud: { url: cloud!.url, dataDir: 'pglite in a temp folder', settings: { inventorySync: 1, inventoryIntervalSeconds: 15, listingPlanner: 1, plannerIntervalSeconds: 2, inboxSyncMinutes: 1, ghl: 'enabled, simulator URL (fake GHL on loopback)' } },
    testmarket: testmarket.url,
    faultProxy: proxy.url,
    fakeGhl: fake.url,
    dealerSite: site.origin,
  });
}, 600_000);

afterAll(async () => {
  for (const w of Object.values(workers)) await w.stopWorker().catch(() => undefined);
  let versions: Versions | null = null;
  const extra: string[] = [];
  // What the checks after the flow find fails the test file, not only a gate.
  const problems: string[] = [];
  const passedBefore = ev.all().filter((g) => g.state === 'PASS').map((g) => g.id);
  let f13Checked = false;
  try {
    // A clean stop of the cloud (the maintenance lock), then the sanitized database evidence.
    if (cloud?.alive) {
      writeFileSync(path.join(cloudDir, 'maintenance.lock'), 'rehearsal evidence\n');
      await Promise.race([cloud.exited, sleep(30_000)]);
      await cloud.kill();
    }
    if (existsSync(path.join(cloudDir, 'pglite'))) {
      const db = await openDb({ kind: 'pglite', dataDir: path.join(cloudDir, 'pglite') });
      try {
        const migrations = (await db.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id')).map((r) => r.id);
        const n = async (sql: string, params: unknown[] = []) => Number((await db.one<{ n: unknown }>(sql, params))!.n);
        const byState = async (table: string, col: string, where = '') =>
          Object.fromEntries((await db.query<{ k: string; n: unknown }>(`SELECT ${col} AS k, count(*) AS n FROM ${table} ${where} GROUP BY ${col} ORDER BY ${col}`)).map((r) => [r.k, Number(r.n)]));
        const dupOps = await n('SELECT count(*) AS n FROM (SELECT tenant_id, operation_key FROM business_operations GROUP BY tenant_id, operation_key HAVING count(*) > 1) d');
        const dupListings = await n("SELECT count(*) AS n FROM (SELECT account_id, vehicle_id FROM listings WHERE status = 'LIVE' GROUP BY account_id, vehicle_id HAVING count(*) > 1) d");
        const dupLeads = await n('SELECT count(*) AS n FROM (SELECT account_id, external_thread_id FROM leads GROUP BY account_id, external_thread_id HAVING count(*) > 1) d');
        // F13 from the database: the inbox syncs of the lead's account created up to the lead itself, split by operation
        // key (a scheduled sync's key starts with sync_inbox:auto:, one asked for by hand through the admin API, the CLI or
        // the dashboard does not). starts_with, not LIKE: "_" is a LIKE wildcard.
        let beforeLead: { scheduled: number; by_hand: number } | 'no lead' = 'no lead';
        if (leads['main']) {
          const row = (await db.one<{ scheduled: unknown; by_hand: unknown }>(
            `SELECT count(*) FILTER (WHERE starts_with(o.operation_key, $2)) AS scheduled,
                    count(*) FILTER (WHERE NOT starts_with(o.operation_key, $2)) AS by_hand
               FROM business_operations o JOIN leads l ON l.tenant_id = o.tenant_id AND l.account_id = o.account_id
              WHERE l.lead_id = $1 AND o.kind = 'SYNC_INBOX' AND o.created_at <= l.created_at`,
            [leads['main'], SCHEDULED_INBOX_KEY_PREFIX],
          ))!;
          beforeLead = { scheduled: Number(row.scheduled), by_hand: Number(row.by_hand) };
          ev.amend(
            'F13',
            { db_inbox_syncs_before_lead_scheduled: beforeLead.scheduled, db_inbox_syncs_before_lead_by_hand: beforeLead.by_hand },
            beforeLead.by_hand > 0
              ? `${beforeLead.by_hand} inbox sync(s) asked for by hand before the lead was captured`
              : beforeLead.scheduled === 0
                ? 'no scheduled inbox sync before the lead was captured'
                : undefined,
          );
          f13Checked = true;
        }
        const inboxSyncsAll = Object.fromEntries(
          (
            await db.query<{ k: string; n: unknown }>(
              `SELECT CASE WHEN starts_with(operation_key, $1) THEN 'scheduled' ELSE 'by_hand' END AS k, count(*) AS n
                 FROM business_operations WHERE kind = 'SYNC_INBOX' GROUP BY 1 ORDER BY 1`,
              [SCHEDULED_INBOX_KEY_PREFIX],
            )
          ).map((r) => [r.k, Number(r.n)]),
        );
        ev.writeJson('db-evidence.json', {
          label: LABEL,
          note: 'Counts and ids only, read after a clean stop; no buyer names, message bodies, contacts or tokens.',
          migrations,
          tenants: await n('SELECT count(*) AS n FROM tenants'),
          dealerships: (await db.query('SELECT dealership_id, tenant_id, timezone FROM dealerships ORDER BY created_at')),
          devices: await db.query('SELECT device_id, tenant_id, dealership_id, status FROM devices ORDER BY paired_at'),
          accounts: await db.query('SELECT account_id, tenant_id, device_id, status, status_reason FROM accounts ORDER BY created_at'),
          vehicles: await byState('vehicles', 'status'),
          listings: await db.query('SELECT listing_id, tenant_id, account_id, vehicle_id, status, external_listing_id FROM listings ORDER BY created_at'),
          listing_plans: await byState('listing_plans', "intent || ':' || state"),
          jobs: await byState('jobs', "kind || ':' || state"),
          business_operations: await byState('business_operations', 'kind'),
          leads: await db.query('SELECT lead_id, tenant_id, account_id, listing_id, vehicle_id, status FROM leads ORDER BY created_at'),
          ghl_operations: await byState('ghl_operations', "kind || ':' || state"),
          inventory_runs: await db.query('SELECT run_id, state, complete, counts FROM inventory_sync_runs ORDER BY started_at').catch(() => 'not read'),
          inbox_syncs: {
            note: `SYNC_INBOX business operations split by operation key: scheduled keys start with ${SCHEDULED_INBOX_KEY_PREFIX}, the others were asked for by hand. A refused request or one that joined a sync already waiting creates none.`,
            before_first_lead: beforeLead,
            whole_run: inboxSyncsAll,
            requests_by_hand_from_this_test: seen.manualSyncs,
          },
          duplicates: { business_operation_keys: dupOps, live_listings_per_account_vehicle: dupListings, leads_per_thread: dupLeads },
        });
        versions = { release: releaseStyleIds(), node: process.version, protocolVersion: PROTOCOL_VERSION, migrations, machine: `${type()} ${release()} (the development PC, not the G10)` };
        extra.push('', `Duplicates in the database after the run: operation keys ${dupOps}, LIVE listings per account and vehicle ${dupListings}, leads per thread ${dupLeads}.`);
      } finally {
        await db.close();
      }
    }
  } catch (err) {
    ev.notes.push(`database evidence not complete: ${String(err).slice(0, 300)}`);
  }
  if (!f13Checked) ev.amend('F13', {}, 'the inbox syncs before the lead were not read from the database (see Notes)');
  for (const g of ev.all()) if (passedBefore.includes(g.id) && g.state !== 'PASS') problems.push(`${g.id} failed a check after the flow: ${g.error ?? ''}`);
  try {
    if (testmarket?.alive) {
      const t = await oracle();
      const owners = Object.fromEntries(t.users.map((u) => [u.userId, u.username]));
      ev.writeJson('oracle-final.json', {
        label: 'TESTMARKET oracle (/__control/state), listings only',
        users: t.users.length,
        listings: t.listings.map((l) => ({ listingId: l.listingId, owner: owners[l.ownerUserId] ?? 'unknown', status: l.status, price: l.price, mileage: l.mileage, vin: l.vin, photos: l.photoIds.length })),
      });
    }
  } catch (err) {
    ev.notes.push(`oracle evidence not read: ${String(err).slice(0, 200)}`);
  }
  if (fake) {
    const tally = (rows: { endpoint: string | null; tokenLocation: string | null }[]) => {
      const out: Record<string, number> = {};
      for (const r of rows) out[`${r.endpoint}@${r.tokenLocation}`] = (out[`${r.endpoint}@${r.tokenLocation}`] ?? 0) + 1;
      return out;
    };
    ev.writeJson('fake-ghl.json', {
      label: 'SIMULATED GHL (in-process fake on loopback)',
      requests: fake.requests.length,
      appliedWritesByEndpointAndLocation: tally(fake.writes()),
      readsByEndpointAndLocation: tally(fake.requests.filter((r) => r.method === 'GET' && r.status === 200)),
      appointmentReadsById_E23: fake.calls('E-23').length,
      appointmentWindowReads_E21: fake.calls('E-21').length,
      r04LostAcknowledgement: seen.r04 ?? 'not reached',
      faults: fake.requests.filter((r) => r.fault).map((r) => ({ seq: r.seq, endpoint: r.endpoint, fault: r.fault, applied: r.applied })),
      appointmentsA: fake.eventsOf(LOC_A).map((e) => ({ id: e['id'], calendarId: e['calendarId'], startTime: e['startTime'], status: e['appointmentStatus'] })),
      appointmentsB: fake.eventsOf(LOC_B).length,
      opportunitiesA: [...fake.location(LOC_A).opportunities.values()].map((o) => ({ id: o['id'], pipelineId: o['pipelineId'], stage: o['pipelineStageId'] })),
    });
  }
  if (proxy) ev.writeJson('fault-proxy.json', { hits: proxy.hits() });
  await proxy?.close().catch(() => undefined);
  await testmarket?.kill().catch(() => undefined);
  await site?.close().catch(() => undefined);
  await fake?.close().catch(() => undefined);
  extra.push(
    '',
    '## How this ran',
    '',
    `- Build: ${distFresh || 'not built'}. Processes: dist/cloud/main.js (${cloudRuns} starts on one data folder), dist/testmarket/main.js behind test/helpers/fault-proxy.ts, dist/worker/main.js per box (${Object.keys(workers).length} worker processes started).`,
    '- The only piece that is not dist: test/tools/pilot-rehearsal-cloud-entry.mjs loads dist/cloud/main.js with a module hook that swaps the inventory fetcher for test/tools/pilot-rehearsal-fetch-wrapper.mjs, which is the real compiled fetcher plus a resolver for the reserved *.test name of the fixture website (127.0.0.1) and the loopback permission the fetcher grants only to tests. The cloud has no setting for a fixture DNS name, on purpose.',
    seen.healthPage === 200
      ? '- The dashboard\'s System health page (/admin/health, obs-1) is in this build: shots/health-1280.jpg and shots/health-390.jpg. Session health is read from the admin CLI diagnose bundle.'
      : seen.healthPage === 404
        ? '- This build has no dashboard health page (/admin/health answered 404: obs-1 is not in it), so there is no health screenshot. Session health is read from the admin CLI diagnose bundle.'
        : '- The health page was not checked (the screenshot step did not finish). Session health is read from the admin CLI diagnose bundle.',
    `- Gates ${GATES.map((g) => g.id).join(', ')}; each one is described in docs/ops/PILOT_REHEARSAL.md.`,
  );
  // The secret scan of everything this run wrote, then the summary.
  const knownSecrets = known.filter((k) => k.length >= 8);
  const findings = scanForSecrets(ev.dir, { knownSecrets });
  ev.writeJson('secret-scan.json', { scanned: 'evidence/runs/<run>/ (identity, profiles, journal and photo cache excluded by design)', knownSecrets: known.length, findings });
  if (findings.length > 0) ev.notes.push(`SECRET SCAN FOUND ${findings.length} item(s): ${JSON.stringify(findings.slice(0, 5))}`);
  const refresh = commitEvidenceRequested();
  const changedSoFar = trackedBefore ? trackedChanges(trackedBefore, trackedState()) : null;
  extra.push(
    '',
    '## Evidence',
    '',
    refresh
      ? `- ${COMMIT_EVIDENCE_SETTING}=1, an operator's explicit refresh: when every gate passes and the scan is clean, these evidence files replace \`${COMMITTED_REL}\` (staged in a temp folder and scanned again there; no process logs, identities, profiles, journals or photo caches). The operator commits that folder.`
      : `- A default run: the evidence stays only in the gitignored run folder \`evidence/runs/<run>/\`; \`${COMMITTED_REL}\` is not touched. An operator refreshes it with ${COMMIT_EVIDENCE_SETTING}=1.`,
    `- Tracked files changed by the run up to this summary (git status --porcelain and SHA-256, against the start): ${changedSoFar === null ? 'not known (not read at the start)' : changedSoFar.length === 0 ? 'none' : changedSoFar.join(', ')}. The same check runs again after the run and fails it on any change${refresh ? ` outside \`${COMMITTED_REL}\`` : ''}.`,
  );
  ev.writeSummary(versions, extra);
  let refreshed = false;
  if (refresh) {
    const notPassed = ev.all().filter((g) => g.state !== 'PASS').map((g) => `${g.id} ${g.state}`);
    if (notPassed.length > 0 || findings.length > 0) {
      const why = notPassed.length > 0 ? `not every gate passed (${notPassed.join(', ')})` : `the secret scan of the run folder found ${findings.length} item(s)`;
      ev.record('evidence.not-refreshed', { reason: why });
      problems.push(`${COMMIT_EVIDENCE_SETTING}=1 but ${COMMITTED_REL} was not refreshed: ${why}`);
    } else {
      const r = refreshCommittedEvidence(ev.dir, COMMITTED, (dir) => scanForSecrets(dir, { knownSecrets }));
      if (r.error !== undefined) {
        // No absolute user path in the recorded error: the committed folder, the temp folder and the home folder.
        const error = r.error.split(COMMITTED).join(COMMITTED_REL.slice(0, -1)).split(path.resolve(tmpdir())).join('<temp>').split(homedir()).join('~');
        ev.record('evidence.not-refreshed', { reason: 'the replacement failed', error });
        problems.push(`replacing ${COMMITTED_REL} failed (${error}); the tracked-file check lists anything it changed, restore it with: git checkout -- ${COMMITTED_REL}`);
      } else if (r.findings.length > 0) {
        ev.record('evidence.not-refreshed', { reason: 'the staged copy failed the secret scan', findings: r.findings.length });
        problems.push(`the staged evidence copy failed the secret scan, ${COMMITTED_REL} left as it was: ${JSON.stringify(r.findings.slice(0, 5))}`);
      } else {
        refreshed = true;
        ev.record('evidence.refreshed', { to: COMMITTED_REL, files: r.copied.length, setting: `${COMMIT_EVIDENCE_SETTING}=1` });
      }
    }
  } else {
    ev.record('evidence.not-refreshed', { reason: `a default run (${COMMIT_EVIDENCE_SETTING} is not 1)`, kept_in: 'evidence/runs/<run>/ (gitignored)' });
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  // A default run changes no tracked file; an operator's refresh changes only the committed evidence folder.
  if (trackedBefore === null) {
    problems.push('the tracked files were not read before the run, so the tracked-file check could not run');
  } else {
    const changed = trackedChanges(trackedBefore, trackedState(), refreshed ? COMMITTED_REL : undefined);
    ev.record('tracked-files.check', { changed, left_out: refreshed ? COMMITTED_REL : null });
    if (changed.length > 0) problems.push(`tracked files changed during the run: ${changed.join(', ')}`);
  }
  if (problems.length > 0) throw new Error(problems.join('; '));
}, 300_000);

describe(`Pilot rehearsal (${LABEL})`, () => {
  it('the doc names every gate the test runs', () => {
    expect(existsSync(DOC), 'docs/ops/PILOT_REHEARSAL.md').toBe(true);
    const doc = readFileSync(DOC, 'utf8');
    for (const g of GATES) {
      expect(doc, `${g.id} in the doc`).toContain(`| ${g.id} | ${g.title} |`);
    }
    expect(doc).toContain('TESTMARKET');
    expect(doc).toContain('SIMULATED GHL');
  });

  it('F01-F04: tenant, dealership, policy, website source, preview and first import', async () => {
    await gate('F01', [], async () => {
      const setup = cliOk(await cli(platformToken, ['setup-dealership', '--tenant', 'Rehearsal Motor Group A', '--dealership', 'Ridgeline Motors (REHEARSAL)', '--timezone', TZ]), 'setup-dealership');
      ids['tenantA'] = setup.tenant_id;
      ids['dealerA'] = setup.dealership_id;
      expect(setup).toMatchObject({ timezone: TZ });
      await ok(asOps('POST', '/v1/admin/staff', { tenant_id: ids['tenantA'], email: ADMIN_A.email, role: 'tenant_admin', password: ADMIN_A.password }), 'tenant admin A');
      tokenA = await staffLogin(cloudUrl(), ADMIN_A.email, ADMIN_A.password);
      known.push(tokenA);
      dash = await dashboardSignIn(ADMIN_A);
      // The listing policy, on the dashboard (APPROVE: every new listing waits for a person).
      const policyPage = `/admin/policies/${ids['dealerA']}`;
      const saved = await dash.post(policyPage, policyPage, {
        approval_mode: 'APPROVE',
        assignment_strategy: 'LEAST_LOADED',
        pinned_account_id: '',
        listings_per_vehicle: '1',
        max_open_listings_per_account: '50',
        daily_create_cap_per_account: '50',
        ramp_initial_daily_cap: '',
        ramp_step: '0',
        ramp_step_days: '1',
      });
      expect(saved.status, saved.text.slice(0, 300)).toBe(303);
      const shown = await dash.page(policyPage);
      expect(shown.html).toContain('value="APPROVE" selected');
      return { tenant_id: ids['tenantA'], dealership_id: ids['dealerA'], timezone: TZ, policy: 'APPROVE via dashboard (303)' };
    });

    await gate('F02', ['F01'], async () => {
      const src = await ok(
        asA('POST', '/v1/admin/inventory/sources', { dealership_id: ids['dealerA'], kind: 'website_structured', name: 'Ridgeline Motors website', base_url: `${site!.origin}/`, authorization_note: NOTE, config: { minDelayMs: 250 } }),
        'create source',
        [201],
      );
      ids['sourceA'] = src.source_id;
      // Gone after one complete run without the car, so the removal step stays short.
      await ok(asA('PUT', `/v1/admin/inventory/sources/${ids['sourceA']}/sync-rules`, { missingRunsForGone: 1, missingHoursForGone: 0 }), 'sync rules');
      const list: Json[] = await ok(asA('GET', '/v1/admin/inventory/sources'), 'sources');
      expect(list.map((s) => s.source_id)).toEqual([ids['sourceA']]);
      return { source_id: ids['sourceA'], kind: 'website_structured', status: src.status };
    });

    await gate('F03', ['F02'], async () => {
      // The website test needs an ACTIVE source, and the scheduler reads a new ACTIVE source on its next tick, so the
      // two can meet. The gate proves what the test itself does: it finds the cars and imports nothing (no vehicle and
      // no run appear while it runs). A window that an inventory run overlapped is measured again once the run ends.
      const runsOf = async (): Promise<Json[]> => ok(asA('GET', `/v1/admin/inventory/runs?source_id=${ids['sourceA']}`), 'runs');
      const idle = () => poll('no inventory run in progress', async () => (await runsOf()).every((r) => !['RUNNING', 'QUEUED', 'PENDING'].includes(r.state)), 120_000, 1000);
      const windows: Record<string, unknown>[] = [];
      for (let attempt = 1; attempt <= 4; attempt++) {
        const vBefore = Object.keys(await vehiclesByVin()).length;
        const rBefore = (await runsOf()).length;
        const viaDash = await dash!.post(`/admin/inventory/sources/${ids['sourceA']}`, `/admin/inventory/sources/${ids['sourceA']}/probe`);
        const viaApi = viaDash.status === 303 ? await asA('POST', `/v1/admin/inventory/sources/${ids['sourceA']}/probe`, {}) : null;
        const vAfter = Object.keys(await vehiclesByVin()).length;
        const rAfter = (await runsOf()).length;
        const w = { attempt, dashboard: viaDash.status, api: viaApi?.status ?? null, vehicles_before: vBefore, vehicles_after: vAfter, runs_before: rBefore, runs_after: rAfter };
        windows.push(w);
        ev.record('inventory.preview.window', w);
        if (viaDash.status === 303 && viaApi?.status === 200 && vBefore === vAfter && rBefore === rAfter) {
          const preview = viaApi.json;
          expect(preview).toMatchObject({ label: 'TESTMARKET', imports: 'NONE', result: 'SUPPORTED' });
          expect(preview.summary.vehicles).toBeGreaterThanOrEqual(4);
          const page = await dash!.page(`/admin/inventory/sources/${ids['sourceA']}`);
          expect(page.html).toContain('Last website test');
          expect(page.html).toContain('Car pages found');
          if (vBefore > 0) ev.notes.push(`F03: the scheduler had already imported ${vBefore} vehicles when the clean website test ran (attempt ${attempt}); the test still changed nothing.`);
          return { vdpCount: preview.probe.vdpCount, previewVehicles: preview.summary.vehicles, wouldImport: preview.summary.wouldImport, imported_by_test: vAfter - vBefore, runs_started_by_test: rAfter - rBefore, attempts: attempt, vehicles_already_imported: vBefore };
        }
        await idle();
      }
      throw new Error(`no clean website-test window in 4 attempts: ${JSON.stringify(windows)}`);
    });

    await gate('F04', ['F03'], async () => {
      // The scheduler reads the resumed source by itself (interval 15 s); no "read now" press.
      const run = await poll('the first scheduled inventory run', async () => {
        const runs: Json[] = await ok(asA('GET', `/v1/admin/inventory/runs?source_id=${ids['sourceA']}`), 'runs');
        const done = runs.find((r) => !['RUNNING', 'QUEUED', 'PENDING'].includes(r.state));
        return done ? ok(asA('GET', `/v1/admin/inventory/runs/${done.run_id}`), 'run') : null;
      }, 120_000, 1000);
      seen.runs.push(run.run_id);
      ev.record('inventory.run.first', { run_id: run.run_id, state: run.state, complete: run.complete, counts: run.counts, via: 'scheduler' });
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
      // Five vehicles: the four listable ones and the NEW F-150, whose page lists no mileage. Since migration 0037 it is
      // imported as a vehicle with no mileage (it used to stay a candidate); the planner holds it (MILEAGE_MISSING).
      expect(run.counts).toMatchObject({ created: 5, soldNotImported: 1 });
      const vehicles = await vehiclesByVin();
      expect(Object.keys(vehicles).sort()).toEqual([...ALL_VINS, '1FTFW1E85RFA12345'].sort());
      for (const [vin, v] of Object.entries(vehicles)) ids[`vehicle:${vin}`] = v.vehicle_id;
      return { run_id: run.run_id, via: 'scheduler', created: run.counts.created, soldNotImported: run.counts.soldNotImported, vehicles: Object.keys(vehicles).length };
    });
  }, 420_000);

  it('F06-F10: GHL link, box pairing, salesperson account, remote sign-in and session health', async () => {
    await gate('F06', ['F01'], async () => {
      const link = cliOk(await cli(platformToken, ['ghl-link-create', '--dealership', ids['dealerA']!, '--location', LOC_A, '--environment', 'sandbox']), 'ghl-link-create');
      ids['linkA'] = link.link_id;
      expect(link.write_mode).toBe('OFF');
      const c = configOf('A');
      cliOk(
        await cli(platformToken, [
          'ghl-link-map', '--link', link.link_id, '--pipeline', c.pipeline_id, '--stage-new', c.stage_new_lead_id, '--stage-engaged', c.stage_engaged_id,
          '--stage-booked', c.stage_appointment_booked_id, '--stage-done', c.stage_appointment_completed_id, '--calendar', c.calendar_id, '--lead-ref-field', c.lead_ref_custom_field_id,
        ]),
        'ghl-link-map',
      );
      const tokenFile = path.join(root, 'ghl-token-a.txt');
      writeFileSync(tokenFile, `${TOKEN_A}\n`);
      const tok = await cli(platformToken, ['ghl-link-token', '--link', link.link_id, '--token-file', tokenFile]);
      rmSync(tokenFile, { force: true });
      const set = cliOk(tok, 'ghl-link-token');
      expect(set).toMatchObject({ credential: 'set' });
      expect(tok.stdout + tok.stderr).not.toContain(TOKEN_A);
      // Write mode TESTMARKET: the admin API (the CLI has no write-mode command; a platform admin must set it).
      const patched = await ok(asOps('PATCH', `/v1/admin/ghl/links/${link.link_id}`, { write_mode: 'TESTMARKET' }), 'write mode');
      expect(patched.write_mode).toBe('TESTMARKET');
      const verified = cliOk(await cli(platformToken, ['ghl-link-verify', '--link', link.link_id]), 'ghl-link-verify');
      expect(verified).toMatchObject({ target: 'SIMULATED', connection: 'OK', missing: [] });
      return { link_id: link.link_id, location: LOC_A, environment: 'sandbox', write_mode: 'TESTMARKET', verify: 'SIMULATED OK, nothing missing' };
    });

    await gate('F07', ['F01'], async () => {
      const code = cliOk(await cli(tokenA, ['pairing-code', '--dealership', ids['dealerA']!, '--device-name', 'Ridgeline box (REHEARSAL)']), 'pairing-code');
      known.push(code.code);
      const dataDir = path.join(root, 'box-a');
      await pairWorker(cloudUrl(), code.code, dataDir, 'Ridgeline box (REHEARSAL)');
      ids['boxADir'] = dataDir;
      workers['a'] = startWorker(dataDir, path.join(ev.dir, 'worker-a-1.log'), 'worker-a');
      const device = await poll('the box online', async () => {
        const devices: Json[] = cliOk(await cli(tokenA, ['devices']), 'devices');
        const d = devices.find((x) => x.name === 'Ridgeline box (REHEARSAL)');
        return d && d.status === 'ACTIVE' && d.last_seen_at ? d : null;
      }, 60_000);
      ids['deviceA'] = device.device_id;
      const reuse = await pairWorker(cloudUrl(), code.code, path.join(root, 'box-a-reuse'), 'reuse').then(() => 'accepted', () => 'refused');
      expect(reuse).toBe('refused');
      return { device_id: device.device_id, status: device.status, agent_version: device.agent_version, code_reused: reuse };
    });

    await gate('F08', ['F07'], async () => {
      const created = await control('/__control/users', { username: SELLER_A.username, password: SELLER_A.password, displayName: SELLER_A.displayName });
      expect(created.status).toBe(201);
      const account = cliOk(
        await cli(tokenA, ['add-account', '--device', ids['deviceA']!, '--name', 'Riley (REHEARSAL)', '--base-url', proxy!.url, '--handle', SELLER_A.username, '--no-auto-reply']),
        'add-account',
      );
      ids['accountA'] = account.account_id;
      expect(account.device_id).toBe(ids['deviceA']);
      return { account_id: account.account_id, status: account.status, base_url: 'testmarket behind the fault proxy', auto_reply: 'off' };
    });

    await gate('F09', ['F08'], async () => {
      const r = await remoteSignIn(dash!, { accountId: ids['accountA']!, testmarketUrl: proxy!.url, username: SELLER_A.username, password: SELLER_A.password }, known);
      expect(r.endedState).toBe('COMPLETED');
      expect(r.frames).toBeGreaterThan(0);
      return { enrollment_id: r.enrollmentId, frames: r.frames, ended: r.endedState };
    });

    await gate('F10', ['F09'], async () => {
      let markedReady = false;
      const health = await poll('account READY and session LOGGED_IN', async () => {
        const d = await diagnose(tokenA, ids['dealerA']!);
        const a = d.accounts.find((x: Json) => x.account_id === ids['accountA']);
        if (a && a.status !== 'READY' && !markedReady && a.last_session_state === 'LOGGED_IN') {
          cliOk(await cli(tokenA, ['ready', '--account', ids['accountA']!]), 'ready');
          markedReady = true;
        }
        return a && a.status === 'READY' && a.last_session_state === 'LOGGED_IN' ? a : null;
      }, 90_000, 1000);
      if (markedReady) ev.notes.push('F10: the account needed the operator step `ready --account` (admin CLI) after the sign-in.');
      return { account: health.status, session: health.last_session_state, marked_ready_by_cli: markedReady };
    });
  }, 360_000);

  it('F05, F11, R02: the first plan approved, then all; the cloud killed mid-flow and restarted', async () => {
    await gate('F05', ['F04', 'F10'], async () => {
      // The APPROVE policy saved through the dashboard form in F01 still holds: its page shows it, and the plans wait
      // for a person (not one CREATE_LISTING job before a plan is approved).
      const policyPage = await dash!.page(`/admin/policies/${ids['dealerA']}`);
      expect(policyPage.html).toContain('value="APPROVE" selected');
      const plans = await poll('4 proposed CREATE plans on the dashboard', async () => {
        const p = await approvablePlans(ids['dealerA']!);
        return p.length === 4 ? p : null;
      }, 90_000, 1000);
      const createBefore = (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'CREATE_LISTING').length;
      expect(createBefore).toBe(0);
      // Without the page's CSRF token the dashboard refuses.
      const noCsrf = await dash!.postWithoutCsrf(`/admin/plans/${plans[0]}/approve`);
      expect(noCsrf).toBe(403);
      const approved = await dash!.post(`/admin/plans?dealership=${ids['dealerA']}`, `/admin/plans/${plans[0]}/approve`);
      expect(approved.status).toBe(303);
      seen.plansApproved = 1;
      const create = await poll('the CREATE_LISTING job of the approved plan', async () => {
        const jobs = (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'CREATE_LISTING');
        return jobs.length === 1 ? jobs[0] : null;
      }, 30_000);
      seen.createJobs.push(create.job_id);
      const done = await waitJob(create.job_id, ['VERIFIED'], 150_000);
      expect((await approvablePlans(ids['dealerA']!)).length).toBe(3);
      return { policy: 'APPROVE (policy page; saved in F01)', plans_proposed: plans.length, create_jobs_before_approval: createBefore, approved: 1, refused_without_csrf: noCsrf, job: create.job_id, job_state: done.state, attempts: done.attempt_no };
    });

    await gate('R02', ['F05'], async () => {
      const page = `/admin/plans?dealership=${ids['dealerA']}`;
      const all = await dash!.post(page, `/admin/plans/dealership/${ids['dealerA']}/approve-all`);
      expect(all.status).toBe(200);
      expect(all.text).toContain('3 plans sent to the box.');
      seen.plansApproved += 3;
      // Kill the cloud while a listing job is in the worker's hands.
      const busy = await poll('a CREATE_LISTING job CLAIMED or SENDING', async () => {
        const jobs = (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'CREATE_LISTING' && !seen.createJobs.includes(j.job_id));
        return jobs.find((j) => ['CLAIMED', 'SENDING'].includes(j.state)) ?? null;
      }, 90_000, 100);
      seen.restartJob = busy.job_id;
      const before = await jobsOf(tokenA);
      await cloud!.kill();
      ev.record('cloud.killed', { during_job: busy.job_id, job_state: busy.state, jobs: before.length });
      await sleep(3000);
      await startCloudProc('after-kill');
      platformToken = await staffLogin(cloudUrl(), PLATFORM.email, PLATFORM.password);
      tokenA = await staffLogin(cloudUrl(), ADMIN_A.email, ADMIN_A.password);
      known.push(platformToken, tokenA);
      dash = await dashboardSignIn(ADMIN_A);
      // Every listing operation ends with one VERIFIED job. An UNKNOWN job is settled only by a read (the operator's
      // "check what happened", admin CLI reconcile): present means VERIFIED; definitively absent means the job FAILED
      // NOT_PRESENT_AFTER_RECONCILE and the cloud queues one new try of the same business operation. Never a resend.
      const createsOf = async () => (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'CREATE_LISTING');
      const reconciledJobs = new Set<string>();
      const verifyJobs: string[] = [];
      const settled = await poll('one VERIFIED CREATE_LISTING job for each of the 4 listing operations', async () => {
        const jobs = await createsOf();
        for (const j of jobs) {
          if (j.state === 'UNKNOWN' && !reconciledJobs.has(j.job_id)) {
            const r = cliOk(await cli(tokenA, ['reconcile', '--id', j.job_id]), 'reconcile');
            reconciledJobs.add(j.job_id);
            verifyJobs.push(r.verify_job_id);
            ev.record('job.reconcile', { job_id: j.job_id, verify_job_id: r.verify_job_id });
          }
          if (j.state === 'FAILED' && j.failure_reason !== 'NOT_PRESENT_AFTER_RECONCILE') throw Object.assign(new Error(`job ${j.job_id} ended FAILED (${j.failure_reason})`), { final: true });
          if (j.state === 'CANCELLED') throw Object.assign(new Error(`job ${j.job_id} was CANCELLED`), { final: true });
        }
        const ops = new Map<string, Json[]>();
        for (const j of jobs) ops.set(j.operation_id, [...(ops.get(j.operation_id) ?? []), j]);
        const done = [...ops.values()].every((js) => js.filter((j) => j.state === 'VERIFIED').length === 1);
        return ops.size === 4 && done ? { jobs, ops } : null;
      }, 300_000, 1000);
      for (const v of verifyJobs) await waitJob(v, ['VERIFIED'], 120_000);
      const failed = settled.jobs.filter((j: Json) => j.state === 'FAILED');
      // A failed try is allowed only when a read proved it absent; then exactly one more try of that operation exists.
      for (const f of failed) {
        expect(reconciledJobs.has(f.job_id), `failed job ${f.job_id} was settled by a read`).toBe(true);
        expect(settled.ops.get(f.operation_id)).toHaveLength(2);
      }
      for (const j of settled.jobs) if (j.state === 'VERIFIED' && !seen.createJobs.includes(j.job_id)) seen.createJobs.push(j.job_id);
      const t = await oracle();
      const mine = sellerListings(t, SELLER_A.username);
      expect(mine.map((l) => l.vin).sort()).toEqual(ALL_VINS);
      return {
        killed_during: busy.state,
        cloud_starts: cloudRuns,
        listing_operations: settled.ops.size,
        create_jobs: settled.jobs.length,
        verified: settled.jobs.length - failed.length,
        reconciled_by_read: reconciledJobs.size,
        absent_after_read_then_one_new_try: failed.length,
        testmarket_listings: mine.length,
        jobs_before_kill: before.length,
      };
    });

    await gate('F11', ['R02'], async () => {
      const t = await oracle();
      const mine = sellerListings(t, SELLER_A.username);
      const listings: Json[] = await ok(asA('GET', '/v1/admin/listings'), 'listings');
      const vehicles = await vehiclesByVin();
      let photosCloud = 0;
      let photosTestmarket = 0;
      const photosPerVehicle: Record<string, number> = {};
      for (const vin of ALL_VINS) {
        const onTm = mine.filter((l) => l.vin === vin);
        expect(onTm, `testmarket listings for ${vin}`).toHaveLength(1);
        expect(onTm[0]!.status).toBe('ACTIVE');
        const v = vehicles[vin];
        expect(onTm[0]!.price).toBe(Number(v.price_cents) / 100);
        expect(onTm[0]!.mileage).toBe(Number(v.mileage));
        // The cloud vehicle's photos as the operator sees them (its dashboard page, each photo fetched through
        // /admin/photos) against the testmarket listing's photos: the same number, the same bytes, the same order.
        const page = await dash!.page(`/admin/vehicles/${encodeURIComponent(v.vehicle_id)}`);
        expect(page.status, `vehicle page of ${vin}`).toBe(200);
        const cloudPhotoPaths = [...page.html.matchAll(/<img src="(\/admin\/photos\/[^"/]+)"/g)].map((m) => m[1]!);
        const cloudHashes: string[] = [];
        for (const p of cloudPhotoPaths) {
          const photo = await dash!.bytes(p);
          expect(photo.status, `cloud photo ${p}`).toBe(200);
          cloudHashes.push(createHash('sha256').update(photo.body).digest('hex'));
        }
        const tmHashes = onTm[0]!.photoIds.map((id) => t.photos.find((p) => p.photoId === id)?.sha256 ?? `missing:${id}`);
        expect(cloudHashes.length, `cloud photos of ${vin}`).toBeGreaterThan(0);
        expect(tmHashes, `testmarket photos of ${vin} equal the cloud vehicle's, in order`).toEqual(cloudHashes);
        photosCloud += cloudHashes.length;
        photosTestmarket += tmHashes.length;
        photosPerVehicle[vin] = tmHashes.length;
        const c = listings.filter((l) => l.vehicle_id === v.vehicle_id && l.status === 'LIVE');
        expect(c, `cloud LIVE listing for ${vin}`).toHaveLength(1);
        expect(c[0].external_listing_id).toBe(onTm[0]!.listingId);
        ids[`listing:${vin}`] = c[0].listing_id;
        ids[`tml:${vin}`] = onTm[0]!.listingId;
      }
      expect(t.listings).toHaveLength(4);
      for (const j of seen.createJobs) expect((await job(j)).state).toBe('VERIFIED');
      expect(await approvablePlans(ids['dealerA']!)).toHaveLength(0);
      return {
        plans_approved: seen.plansApproved,
        testmarket_active: mine.length,
        testmarket_total: t.listings.length,
        cloud_live: listings.filter((l) => l.status === 'LIVE').length,
        photos_cloud: photosCloud,
        photos_testmarket: photosTestmarket,
        photo_sha256_equal_in_order: true,
        photos_per_vehicle: photosPerVehicle,
      };
    });
  }, 900_000);

  it('F12-F17: inquiry, scheduled inbox sync, GHL contact and opportunity, availability and an approved booking', async () => {
    await gate('F12', ['F11'], async () => {
      const sent = await control('/__control/buyer-message', { listingId: ids[`tml:${VIN.outback}`], buyerName: BUYERS.main.name, body: BUYERS.main.body });
      expect(sent.status).toBe(201);
      threads['main'] = sent.json.threadId;
      return { listing: ids[`tml:${VIN.outback}`], thread: sent.json.threadId, message: sent.json.messageId };
    });

    await gate('F13', ['F12'], async () => {
      // Nobody presses "sync inbox": the cloud's inbox schedule (1 minute) asks the box by itself.
      const lead = await poll('the inquiry as a lead', () => leadOfThread(tokenA, threads['main']!), 180_000, 2000);
      leads['main'] = lead.lead_id;
      expect(lead).toMatchObject({ tenant_id: ids['tenantA'], dealership_id: ids['dealerA'], account_id: ids['accountA'], listing_id: ids[`listing:${VIN.outback}`], vehicle_id: ids[`vehicle:${VIN.outback}`] });
      const accounts: Json[] = await ok(asA('GET', '/v1/admin/accounts'), 'accounts');
      const acc = accounts.find((a) => a.account_id === ids['accountA']);
      expect(acc.inbox_sync_scheduled_at).toBeTruthy();
      // Counted where the test asks for one (the admin CLI sync-inbox); the database split by operation key, up to the
      // lead's creation, is added after the clean stop (afterAll) and fails this gate if a sync by hand came first.
      expect(seen.manualSyncs, 'inbox syncs this test asked for by hand before the lead').toBe(0);
      const syncs = (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'SYNC_INBOX');
      return { lead_id: lead.lead_id, listing_id: lead.listing_id, vehicle_id: lead.vehicle_id, status: lead.status, sync_inbox_jobs: syncs.length, scheduled_at_set: true, manual_sync_requests_by_test_before_lead: seen.manualSyncs };
    });

    let contactId = '';
    let opportunityId = '';
    await gate('F14', ['F13', 'F06'], async () => {
      const r = await asOps('POST', `${dA()}/leads/${leads['main']}/sync`, { request_id: 'rehearsal-sync-main', contact: { display_name: BUYERS.main.name, email: BUYERS.main.email, provenance: { kind: 'staff' } } });
      expect(r.status).toBe(200);
      expect(r.json.status).toBe('QUEUED');
      const view = await poll('the lead SYNCED to GHL', async () => {
        const v = (await asOps('GET', `${dA()}/leads/${leads['main']}/sync`)).json?.ghl;
        return v?.status === 'SYNCED' ? v : null;
      }, 60_000);
      contactId = view.contactId;
      opportunityId = view.opportunityId;
      expect(fake!.calls('E-06').length + fake!.calls('E-07').length).toBeGreaterThan(0);
      expect(fake!.writes({ endpoint: 'E-09' })).toHaveLength(1);
      expect(fake!.writes({ endpoint: 'E-17' })).toHaveLength(1);
      const opp = fake!.location(LOC_A).opportunities.get(opportunityId);
      expect(opp?.['pipelineId']).toBe(configOf('A').pipeline_id);
      expect(opp?.['pipelineStageId']).toBe(configOf('A').stage_new_lead_id);
      return { contact_id: contactId, opportunity_id: opportunityId, lookups: fake!.calls('E-06').length + fake!.calls('E-07').length, contact_creates: 1, opportunity_creates: 1, stage: 'New Lead' };
    });

    let slot = '';
    await gate('F15', ['F14'], async () => {
      const a = await ok(asOps('GET', `${dA()}/availability?lead_id=${leads['main']}`), 'availability');
      expect(a.timezone).toBe(TZ);
      expect(a.slots.length).toBeGreaterThan(0);
      slot = a.slots[0].start;
      seen.slot = slot;
      expect(slot).toMatch(/-0[56]:00$/);
      return { timezone: a.timezone, slots: a.slots.length, first: slot };
    });

    let booking: Json = null;
    await gate('F16', ['F15'], async () => {
      const r = await asOps('POST', `${dA()}/leads/${leads['main']}/bookings`, { request_id: 'rehearsal-book-main', slot_start: slot, approval_ref: APPROVAL });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ ok: true, status: 'BOOKED', verified: true, simulated: true });
      booking = r.json;
      expect(fake!.writes({ endpoint: 'E-22' })).toHaveLength(1);
      return { approval_ref: APPROVAL, appointment_id: r.json.appointmentId, ghl_event_id: r.json.ghlEventId, appointment_creates: 1 };
    });

    await gate('F17', ['F16'], async () => {
      const events = fake!.eventsOf(LOC_A);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ id: booking.ghlEventId, calendarId: configOf('A').calendar_id, contactId });
      expect(fake!.calls('E-23').some((c) => c.path.endsWith(booking.ghlEventId))).toBe(true);
      const status = await ok(asOps('GET', `${dA()}/bookings?lead_id=${leads['main']}`), 'bookings');
      expect(status.bookings).toEqual([expect.objectContaining({ state: 'BOOKED', verified: true, ghlEventId: booking.ghlEventId, requestId: 'rehearsal-book-main' })]);
      await poll('the opportunity in Appointment Booked', async () => fake!.location(LOC_A).opportunities.get(opportunityId)?.['pipelineStageId'] === configOf('A').stage_appointment_booked_id, 60_000);
      const ghl = await ok(asOps('GET', `${dA()}/status`), 'GHL status');
      expect(ghl.connection).toMatchObject({ locationId: LOC_A, state: 'ACTIVE', writeMode: 'TESTMARKET' });
      expect(ghl.operations.bookings).toEqual({ BOOKED: 1 });
      return { read_backs: fake!.calls('E-23').length, booking_state: 'BOOKED', verified: true, stage: 'Appointment Booked', status_bookings: ghl.operations.bookings };
    });
  }, 600_000);

  it('R01, R04: repeated deliveries create nothing new; a lost GHL acknowledgement is settled by a read', async () => {
    await gate('R01', ['F17'], async () => {
      const writesBefore = fake!.writes().length;
      const tmBefore = (await oracle()).listings.length;
      const createsBefore = (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'CREATE_LISTING').length;
      // The same GHL lead sync and the same booking request again.
      expect((await asOps('POST', `${dA()}/leads/${leads['main']}/sync`, { request_id: 'rehearsal-sync-main', contact: { display_name: BUYERS.main.name, email: BUYERS.main.email, provenance: { kind: 'staff' } } })).status).toBe(200);
      const dupBook = await asOps('POST', `${dA()}/leads/${leads['main']}/bookings`, { request_id: 'rehearsal-book-main', slot_start: seen.slot, approval_ref: APPROVAL });
      expect(dupBook.json).toMatchObject({ ok: true, status: 'BOOKED' });
      // The same inquiry delivered again into the same thread, then a second buyer on another listing.
      const redelivered = await control('/__control/buyer-message', { listingId: ids[`tml:${VIN.outback}`], buyerName: BUYERS.main.name, body: BUYERS.main.body, threadId: threads['main'] });
      expect(redelivered.status).toBe(201);
      expect(redelivered.json.threadId).toBe(threads['main']);
      const second = await control('/__control/buyer-message', { listingId: ids[`tml:${VIN.crv}`], buyerName: BUYERS.second.name, body: BUYERS.second.body });
      expect(second.status).toBe(201);
      threads['second'] = second.json.threadId;
      // An operator inbox sync from the CLI, waited for.
      const sync = await syncInboxByHand(tokenA, ids['accountA']!, ['--wait', '--timeout-s', '150']);
      const synced = cliOk(sync, 'sync-inbox --wait');
      expect(synced.state).toBe('VERIFIED');
      const lead2 = await poll('the second inquiry as a lead', () => leadOfThread(tokenA, threads['second']!), 120_000, 2000);
      leads['second'] = lead2.lead_id;
      const mainLeads = (await ok(asA('GET', '/v1/admin/leads'), 'leads') as Json[]).filter((l) => l.external_thread_id === threads['main']);
      expect(mainLeads).toHaveLength(1);
      // The same listing asked for again: the existing one, no new job and nothing new on testmarket.
      const again = await asA('POST', '/v1/admin/listings', { account_id: ids['accountA'], vehicle_id: ids[`vehicle:${VIN.outback}`] });
      expect(again.status).toBe(200);
      expect(again.json.created).toBe(false);
      await sleep(5000);
      expect((await oracle()).listings.length).toBe(tmBefore);
      const creates = (await jobsOf(tokenA, ids['accountA'])).filter((j) => j.kind === 'CREATE_LISTING');
      expect(creates).toHaveLength(createsBefore);
      expect(fake!.writes().length).toBe(writesBefore);
      expect(fake!.eventsOf(LOC_A)).toHaveLength(1);
      return {
        ghl_writes_before: writesBefore,
        ghl_writes_after: fake!.writes().length,
        duplicate_booking: dupBook.status,
        leads_for_main_thread: mainLeads.length,
        listing_request_repeated: again.status,
        create_jobs: creates.length,
        testmarket_listings: tmBefore,
        cli_sync_inbox: synced.state,
      };
    });

    await gate('R04', ['R01'], async () => {
      const lead = leads['second']!;
      const s = await asOps('POST', `${dA()}/leads/${lead}/sync`, { request_id: 'rehearsal-sync-second', contact: { display_name: BUYERS.second.name, email: BUYERS.second.email, provenance: { kind: 'staff' } } });
      expect(s.status).toBe(200);
      await poll('the second lead SYNCED', async () => (await asOps('GET', `${dA()}/leads/${lead}/sync`)).json?.ghl?.status === 'SYNCED', 60_000);
      const a = await ok(asOps('GET', `${dA()}/availability?lead_id=${lead}`), 'availability');
      const slot = a.slots[1]?.start ?? a.slots[0].start;
      const appliedBefore = e22Applied(LOC_A);
      const lastSeq = () => fake!.requests.at(-1)?.seq ?? 0;
      const seqBefore = lastSeq();
      // GHL applies the appointment, then the connection drops before the answer.
      fake!.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-22' });
      const r = await asOps('POST', `${dA()}/leads/${lead}/bookings`, { request_id: 'rehearsal-book-lostack', slot_start: slot, approval_ref: APPROVAL });
      expect(r.status).toBe(202);
      expect(r.json.error.code).toBe('BOOKING_UNKNOWN');
      expect(e22Applied(LOC_A)).toBe(appliedBefore + 1);
      // The lost acknowledgement in the fake GHL's request log: applied, then the connection reset before the answer.
      const lost = fake!.requests.find((x) => x.seq > seqBefore && x.endpoint === 'E-22' && x.fault === 'reset-after-apply' && x.applied);
      expect(lost, 'the E-22 call whose answer was lost').toBeTruthy();
      const eventId = lost!.objectId!;
      const event = fake!.eventsOf(LOC_A).find((e) => e['id'] === eventId);
      expect(event, 'the appointment GHL applied').toBeTruthy();
      const sentBefore = fake!.requests.filter((x) => x.endpoint === 'E-22').length;
      // The cloud's own runner settles it with a read when the reconcile time comes (about 30 s), never a resend.
      let bookedSeenSeq = 0;
      const settled = await poll('the lost acknowledgement settled BOOKED', async () => {
        const b = (await ok(asOps('GET', `${dA()}/bookings?request_id=rehearsal-book-lostack`), 'bookings')).bookings[0];
        if (b?.state !== 'BOOKED') return null;
        bookedSeenSeq = lastSeq(); // every GHL call made before the booking showed BOOKED has a seq up to this one
        return b;
      }, 240_000, 2000);
      expect(settled.verified).toBe(true);
      expect(settled.ghlEventId, 'BOOKED names the appointment GHL applied').toBe(eventId);
      // The read that settled it: after the lost acknowledgement and before BOOKED, a successful read of location A
      // that can see this appointment, by its id (E-23) or in a calendar window that covers it (E-21).
      const start = Date.parse(String(event!['startTime']));
      const end = Date.parse(String(event!['endTime']));
      const settling = fake!.requests.filter(
        (x) =>
          x.seq > lost!.seq &&
          x.seq <= bookedSeenSeq &&
          x.method === 'GET' &&
          x.tokenLocation === LOC_A &&
          x.status === 200 &&
          ((x.endpoint === 'E-23' && x.path.replace(/\/+$/, '').endsWith(`/${eventId}`)) ||
            (x.endpoint === 'E-21' &&
              (!x.query['calendarId'] || x.query['calendarId'] === event!['calendarId']) &&
              Number(x.query['startTime']) < end &&
              Number(x.query['endTime']) > start)),
      );
      expect(settling.length, 'a GHL read after the lost acknowledgement and before BOOKED').toBeGreaterThan(0);
      seen.r04 = {
        lost_ack: { seq: lost!.seq, endpoint: lost!.endpoint, fault: lost!.fault, applied: lost!.applied, status: lost!.status },
        event_id: eventId,
        settling_reads: settling.map((x) => ({ seq: x.seq, endpoint: x.endpoint, status: x.status })),
        booked_seen_by_seq: bookedSeenSeq,
      };
      ev.record('r04.settling-reads', seen.r04);
      expect(fake!.requests.filter((x) => x.endpoint === 'E-22').length).toBe(sentBefore);
      expect(e22Applied(LOC_A)).toBe(appliedBefore + 1);
      const contact = (await asOps('GET', `${dA()}/leads/${lead}/sync`)).json.ghl.contactId;
      expect(fake!.eventsOf(LOC_A).filter((e) => e['contactId'] === contact)).toHaveLength(1);
      const repeat = await asOps('POST', `${dA()}/leads/${lead}/bookings`, { request_id: 'rehearsal-book-lostack', slot_start: slot, approval_ref: APPROVAL });
      expect(repeat.json).toMatchObject({ ok: true, status: 'BOOKED', ghlEventId: settled.ghlEventId });
      expect(fake!.requests.filter((x) => x.endpoint === 'E-22').length).toBe(sentBefore);
      return {
        first_answer: `202 ${r.json.error.code}`,
        lost_ack_seq: lost!.seq,
        settled_by: settling[0]!.endpoint,
        settling_reads_e21: settling.filter((x) => x.endpoint === 'E-21').length,
        settling_reads_e23: settling.filter((x) => x.endpoint === 'E-23').length,
        booked_seen_by_seq: bookedSeenSeq,
        appointment_creates_sent: sentBefore,
        applied: e22Applied(LOC_A),
        settled: settled.state,
        verified: settled.verified,
        appointments_for_contact: 1,
      };
    });
  }, 600_000);

  it('R03, F18, F19: a restarted worker keeps its profile and journal; a price change and a removal reach testmarket', async () => {
    await gate('R03', ['F11'], async () => {
      const journal = path.join(ids['boxADir']!, 'journal.db');
      await workers['a']!.stopWorker();
      const readJournal = () => {
        const db = new DatabaseSync(journal, { readOnly: true });
        try {
          return db.prepare('SELECT job_id, attempt_no, kind, state, outcome FROM attempts ORDER BY created_at').all() as { job_id: string; attempt_no: number; kind: string; state: string; outcome: string | null }[];
        } finally {
          db.close();
        }
      };
      const before = readJournal();
      expect(before.filter((r) => r.kind === 'CREATE_LISTING').length).toBeGreaterThanOrEqual(4);
      const profiles = path.join(ids['boxADir']!, 'profiles');
      expect(existsSync(profiles)).toBe(true);
      workers['a'] = startWorker(ids['boxADir']!, path.join(ev.dir, 'worker-a-2.log'), 'worker-a');
      const sync = cliOk(await syncInboxByHand(tokenA, ids['accountA']!, ['--wait', '--timeout-s', '150']), 'sync-inbox after restart');
      expect(sync.state).toBe('VERIFIED');
      const health = await poll('session LOGGED_IN after the restart', async () => {
        const d = await diagnose(tokenA, ids['dealerA']!);
        const a = d.accounts.find((x: Json) => x.account_id === ids['accountA']);
        return a?.status === 'READY' && a.last_session_state === 'LOGGED_IN' ? a : null;
      }, 60_000, 1000);
      const after = readJournal();
      for (const row of before) expect(after.some((r) => r.job_id === row.job_id && r.attempt_no === row.attempt_no), `journal row ${row.job_id}`).toBe(true);
      return { journal_rows_before: before.length, journal_rows_after: after.length, kept: before.length, session: health.last_session_state, sync_after_restart: sync.state, signed_in_again: 'no (profile kept)' };
    });

    let run: Json = null;
    await gate('F18', ['F11'], async () => {
      site!.replacePage(V.outback, fixtureFile(V.outback).split('"price": "24995"').join('"price": "23995"'));
      for (const map of SITEMAPS) {
        const lines = fixtureFile(map).split('\n').filter((line) => !line.includes(`{{origin}}${V.cx5}</loc>`));
        site!.replacePage(map, lines.join('\n'), 'application/xml; charset=utf-8');
      }
      run = await runSource(tokenA, ids['sourceA']!, 'price-and-removal');
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true });
      expect(run.counts).toMatchObject({ created: 0, markedGone: 1 });
      expect(run.counts.updated).toBeGreaterThanOrEqual(1);
      const update = await poll('the UPDATE_LISTING job VERIFIED', async () => {
        const j = (await jobsOf(tokenA, ids['accountA'])).filter((x) => x.kind === 'UPDATE_LISTING');
        return j.length >= 1 && j.every((x) => x.state === 'VERIFIED') ? j : null;
      }, 150_000, 1000);
      const o = (await oracle()).listings.filter((l) => l.vin === VIN.outback);
      expect(o).toHaveLength(1);
      expect(o[0]).toMatchObject({ status: 'ACTIVE', price: 23_995 });
      return { run_id: run.run_id, via: 'admin API run now', updated: run.counts.updated, update_jobs: update.length, testmarket_price: o[0]!.price };
    });

    await gate('F19', ['F18'], async () => {
      const retire = await poll('the RETIRE_LISTING job VERIFIED', async () => {
        const j = (await jobsOf(tokenA, ids['accountA'])).filter((x) => x.kind === 'RETIRE_LISTING');
        return j.length === 1 && j[0].state === 'VERIFIED' ? j : null;
      }, 150_000, 1000);
      const c = (await oracle()).listings.filter((l) => l.vin === VIN.cx5);
      expect(c).toHaveLength(1);
      expect(c[0]!.status).toBe('SOLD');
      const listing = (await ok(asA('GET', '/v1/admin/listings'), 'listings') as Json[]).find((l) => l.listing_id === ids[`listing:${VIN.cx5}`]);
      expect(listing.status).toBe('RETIRED');
      return { markedGone: run.counts.markedGone, retire_jobs: retire.length, testmarket: c[0]!.status, cloud_listing: listing.status };
    });
  }, 600_000);

  it('R05: a second dealership in another tenant cannot see or change the first one', async () => {
    await gate('R05', ['F17'], async () => {
      const setup = cliOk(await cli(platformToken, ['setup-dealership', '--tenant', 'Rehearsal Motor Group B', '--dealership', 'Summit Cars (REHEARSAL)', '--timezone', TZ]), 'setup-dealership B');
      ids['tenantB'] = setup.tenant_id;
      ids['dealerB'] = setup.dealership_id;
      await ok(asOps('POST', '/v1/admin/staff', { tenant_id: ids['tenantB'], email: ADMIN_B.email, role: 'tenant_admin', password: ADMIN_B.password }), 'tenant admin B');
      tokenB = await staffLogin(cloudUrl(), ADMIN_B.email, ADMIN_B.password);
      known.push(tokenB);
      // B's own box, worker, salesperson account and sign-in.
      const code = cliOk(await cli(tokenB, ['pairing-code', '--dealership', ids['dealerB'], '--device-name', 'Summit box (REHEARSAL)']), 'pairing-code B');
      known.push(code.code);
      const dirB = path.join(root, 'box-b');
      await pairWorker(cloudUrl(), code.code, dirB, 'Summit box (REHEARSAL)');
      workers['b'] = startWorker(dirB, path.join(ev.dir, 'worker-b-1.log'), 'worker-b');
      const deviceB = await poll('box B online', async () => {
        const d: Json[] = cliOk(await cli(tokenB, ['devices']), 'devices B');
        return d.find((x) => x.status === 'ACTIVE' && x.last_seen_at) ?? null;
      }, 60_000);
      expect((await control('/__control/users', { username: SELLER_B.username, password: SELLER_B.password, displayName: SELLER_B.displayName })).status).toBe(201);
      const accountB = cliOk(await cli(tokenB, ['add-account', '--device', deviceB.device_id, '--name', 'Blake (REHEARSAL)', '--base-url', proxy!.url, '--handle', SELLER_B.username, '--no-auto-reply']), 'add-account B');
      const dashB = await dashboardSignIn(ADMIN_B);
      const signIn = await remoteSignIn(dashB, { accountId: accountB.account_id, testmarketUrl: proxy!.url, username: SELLER_B.username, password: SELLER_B.password }, known);
      expect(signIn.endedState).toBe('COMPLETED');
      // B's GHL link on its own location.
      const linkB = cliOk(await cli(platformToken, ['ghl-link-create', '--dealership', ids['dealerB'], '--location', LOC_B, '--environment', 'sandbox']), 'ghl-link-create B');
      const fileB = path.join(root, 'ghl-token-b.txt');
      writeFileSync(fileB, `${TOKEN_B}\n`);
      cliOk(await cli(platformToken, ['ghl-link-token', '--link', linkB.link_id, '--token-file', fileB]), 'ghl-link-token B');
      rmSync(fileB, { force: true });

      const aWritesBefore = fake!.writes().filter((w) => w.tokenLocation === LOC_A).length;
      const aJobsBefore = (await jobsOf(tokenA)).filter((j) => j.kind !== 'SYNC_INBOX').length;
      const aListingsBefore = sellerListings(await oracle(), SELLER_A.username).map((l) => `${l.listingId}:${l.status}`).sort();
      const createJob = seen.createJobs[0]!;
      // B sees nothing of A.
      const bJobs = await jobsOf(tokenB);
      expect(bJobs.every((j) => j.account_id !== ids['accountA'])).toBe(true);
      const bLeads: Json[] = await ok(api(tokenB, 'GET', '/v1/admin/leads'), 'leads B');
      expect(bLeads.some((l) => l.tenant_id === ids['tenantA'])).toBe(false);
      const bListings: Json[] = await ok(api(tokenB, 'GET', '/v1/admin/listings'), 'listings B');
      expect(bListings.some((l) => l.tenant_id === ids['tenantA'])).toBe(false);
      const bVehicles: Json[] = await ok(api(tokenB, 'GET', '/v1/admin/vehicles'), 'vehicles B');
      expect(bVehicles.some((v) => v.dealership_id === ids['dealerA'])).toBe(false);
      const refused: Record<string, number> = {};
      const tries: [string, string, unknown?][] = [
        ['GET', `/v1/admin/jobs/${createJob}`],
        ['POST', `/v1/admin/jobs/${createJob}/reconcile`, {}],
        ['GET', `/v1/admin/inventory/sources/${ids['sourceA']}`],
        ['POST', `/v1/admin/inventory/sources/${ids['sourceA']}/run`, {}],
        ['POST', '/v1/admin/listings', { account_id: ids['accountA'], vehicle_id: ids[`vehicle:${VIN.outback}`] }],
        ['POST', `/v1/admin/listings/${ids[`listing:${VIN.outback}`]}/retire`],
        ['POST', `/v1/admin/accounts/${ids['accountA']}/sync-inbox`],
        ['GET', `${dA()}/status`],
        ['GET', `${dA()}/bookings?lead_id=${leads['main']}`],
        ['POST', `${dA()}/leads/${leads['main']}/bookings`, { request_id: 'rehearsal-cross-book', slot_start: new Date().toISOString(), approval_ref: 'cross-tenant probe (REHEARSAL)' }],
        ['GET', `/v1/admin/ghl/links/${ids['linkA']}`],
      ];
      for (const [method, p, body] of tries) {
        if (p.endsWith('/sync-inbox')) seen.manualSyncs++; // asked for by hand too (and refused)
        const r = await api(tokenB, method, p, body);
        refused[`${method} ${p.replace(/[a-z]+_[A-Za-z0-9_-]+/g, ':id')}`] = r.status;
        expect([403, 404], `${method} ${p} as tenant B`).toContain(r.status);
      }
      // B's dashboard does not show A's pages either.
      const pageA = await dashB.page(`/admin/plans?dealership=${ids['dealerA']}`);
      expect([403, 404]).toContain(pageA.status);
      const diagA = await cli(tokenB, ['diagnose', '--dealership', ids['dealerA']]);
      expect(diagA.code).not.toBe(0);
      await sleep(3000);
      expect(fake!.writes().filter((w) => w.tokenLocation === LOC_A).length).toBe(aWritesBefore);
      const aJobsAfter = (await jobsOf(tokenA)).filter((j) => j.kind !== 'SYNC_INBOX').length;
      expect(aJobsAfter).toBe(aJobsBefore);
      expect(sellerListings(await oracle(), SELLER_A.username).map((l) => `${l.listingId}:${l.status}`).sort()).toEqual(aListingsBefore);
      return { tenant_b: ids['tenantB'], box_b: deviceB.device_id, account_b: accountB.account_id, link_b: linkB.link_id, refused: Object.keys(refused).length, statuses: [...new Set(Object.values(refused))], a_jobs_before: aJobsBefore, a_ghl_writes_unchanged: aWritesBefore };
    });
  }, 480_000);

  it('R06: disabling the account and then revoking the box stops further jobs', async () => {
    await gate('R06', ['F11'], async () => {
      // Start from a quiet account: an inbox sync already with the box would be the one a new request returns.
      await poll('no inbox sync with the box', async () => (await jobsOf(tokenA, ids['accountA'])).every((j) => !['CLAIMED', 'SENDING'].includes(j.state)), 120_000, 1000);
      const disabled = cliOk(await cli(tokenA, ['disable-account', '--account', ids['accountA']!]), 'disable-account');
      expect(disabled.status).toBe('DISABLED');
      // A disabled account is the stop control: a request may still be queued, but no job is handed out for it
      // (claimJob needs READY). The box is online and polling the whole time.
      let waiting = cliOk(await syncInboxByHand(tokenA, ids['accountA']!), 'sync-inbox on the disabled account');
      if (waiting.state !== 'QUEUED') {
        // A scheduled sync the box took before the disable (read only): let it end, then ask again.
        await waitJob(waiting.job_id, ['VERIFIED', 'FAILED', 'UNKNOWN'], 120_000);
        waiting = cliOk(await syncInboxByHand(tokenA, ids['accountA']!), 'sync-inbox on the disabled account');
      }
      expect(waiting.state).toBe('QUEUED');
      await sleep(8000);
      const held = await job(waiting.job_id);
      expect(held.state, 'a job of a disabled account is not handed out').toBe('QUEUED');
      expect(workers['a']!.alive).toBe(true);
      // Revoking the box cancels what was queued for it and refuses every new request.
      const revoked = cliOk(await cli(tokenA, ['revoke-device', '--device', ids['deviceA']!]), 'revoke-device');
      expect(revoked.revoked ?? revoked.device_id).toBeTruthy();
      const cancelled = await waitJob(waiting.job_id, ['CANCELLED'], 15_000);
      expect(cancelled.failure_reason).toBe('DEVICE_REVOKED');
      const refusedSync = await syncInboxByHand(tokenA, ids['accountA']!);
      expect(refusedSync.code).not.toBe(0);
      expect(`${refusedSync.stdout}${refusedSync.stderr}`).toContain('DEVICE_REVOKED');
      const before = await jobsOf(tokenA, ids['accountA']);
      const live = before.filter((j) => LIVE_JOB.includes(j.state) && j.state !== 'UNKNOWN');
      // Past the inbox schedule interval (1 minute): the cloud asks for nothing more on this account.
      await sleep(70_000);
      const after = await jobsOf(tokenA, ids['accountA']);
      expect(after.length).toBe(before.length);
      expect(after.filter((j) => ['CLAIMED', 'SENDING'].includes(j.state))).toHaveLength(0);
      const devices: Json[] = cliOk(await cli(tokenA, ['devices']), 'devices');
      expect(devices.find((d) => d.device_id === ids['deviceA'])?.status).toBe('REVOKED');
      const d = await diagnose(tokenA, ids['dealerA']!);
      return {
        account: disabled.status,
        disabled_request: `${held.state} after 8 s (not handed out)`,
        at_revoke: `${cancelled.state} ${cancelled.failure_reason}`,
        sync_after_revoke_exit: refusedSync.code,
        device: 'REVOKED',
        jobs_before: before.length,
        jobs_after_70s: after.length,
        live_jobs_at_revoke: live.length,
        diagnose_devices: d.devices.length,
      };
    });
  }, 240_000);

  it('dashboard screenshots of plans, listings, exceptions, accounts and GHL (1280 and 390 px), and the health page when the build has it', async () => {
    const viewer = await DashboardViewer.open(cloudUrl(), ADMIN_A, path.join(ev.dir, 'shots'));
    try {
      const pages: [string, string, string][] = [
        [`/admin/plans?dealership=${ids['dealerA']}`, 'plans', 'testmarket'],
        ['/admin/listings', 'listings', 'testmarket'],
        ['/admin/exceptions', 'exceptions', 'testmarket'],
        ['/admin/accounts', 'accounts', 'testmarket'],
        [`/admin/ghl/${ids['dealerA']}`, 'ghl', 'testmarket'],
      ];
      // obs-1's System health page, when this build has it (this branch's base does not): 200, or 404 without it.
      seen.healthPage = await viewer.status('/admin/health');
      expect([200, 404], `/admin/health answered ${seen.healthPage}`).toContain(seen.healthPage);
      if (seen.healthPage === 200) pages.push(['/admin/health', 'health', 'testmarket']);
      const shots: Record<string, number> = {};
      for (const [p, name, banner] of pages) {
        const v = await viewer.visit(p, name);
        expect(v.status, p).toBe(200);
        expect(v.text.toLowerCase()).toContain(banner);
        if (name === 'health') expect(v.text).toContain('System health');
        shots[name] = v.shots.length;
      }
      ev.record('dashboard.screenshots', { shots, health_page: seen.healthPage === 200 ? 'captured' : 'not in this build (/admin/health answered 404)' });
    } finally {
      await viewer.close();
    }
  }, 180_000);
});

// The release-style ids are also read once at load time, so a failure in git is visible early.
void gitInfo;
