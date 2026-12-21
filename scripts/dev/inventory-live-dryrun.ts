import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultConfig, type Cloud } from '../../src/cloud/context.js';
import { openDb } from '../../src/cloud/db/db.js';
import { runMigrations } from '../../src/cloud/db/migrate.js';
import { inventoryAddressProblem } from '../../src/cloud/inventory/address.js';
import { createSafeFetcher, type Clock, type SafeFetcherOptions } from '../../src/cloud/inventory/fetch/index.js';
import { previewOptionsOf, previewSource } from '../../src/cloud/inventory/preview/index.js';
import { inventorySyncFor, setSourceSyncRules } from '../../src/cloud/inventory/sync/index.js';
import { startCloudServer, type CloudServer } from '../../src/cloud/server.js';
import { createAccount, setAccountReady } from '../../src/cloud/services/accounts.js';
import { createPairingCode, pairDevice } from '../../src/cloud/services/devices.js';
import { createInventorySource } from '../../src/cloud/services/inventory-sources.js';
import { planListings, setListingPolicy } from '../../src/cloud/services/listing-planner/index.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../../src/cloud/services/tenancy.js';
import { InventoryAgent, type AgentFetcher } from '../../src/inventory-agent/agent.js';
import { AgentCloudClient } from '../../src/inventory-agent/cloud.js';
import { PageFetcher, type PageFetcherOptions } from '../../src/inventory-agent/fetcher.js';
import { loadOrCreateAgentKey, PUBLIC_KEY_FILE } from '../../src/inventory-agent/identity.js';
import { readTreeResidentMib } from '../../src/inventory-agent/memory.js';
import { generateEd25519, randomToken } from '../../src/shared/crypto.js';
import { silentLogger } from '../../src/shared/log.js';
import { PROTOCOL_VERSION } from '../../src/shared/protocol.js';
import { CloudClient } from '../../src/worker/cloud-client.js';
import { InventoryAgentKeyRegistrar } from '../../src/worker/inventory_agent_key.js';

/*
 * One dry run of website inventory collection against ONE real, authorized dealership website, with the real pieces in
 * one process on this PC:
 *
 *   the website  <-  the box's inventory agent classes (own key, poll loop, an ordinary HEADED Chromium)
 *                <-  an in-process cloud on a throwaway in-memory database: the agent routes, the broker, the safe
 *                    fetcher (robots.txt, 2 s between requests, challenge detection), the website_json adapter, the
 *                    sync engine, the website test and the listing planner.
 *
 * Production rules apply to the website path: public addresses only, robots.txt obeyed, the page's scripts never run,
 * nothing retried against a refusal. Nothing is posted anywhere, nothing touches a real cloud, a real box or Facebook,
 * and the database is gone when the script ends. Only numbers and the vehicle list are written (summary.json,
 * vehicles.csv): no page body and no photo is saved.
 *
 *   npx tsx scripts/dev/inventory-live-dryrun.ts --site https://www.example.com \
 *     --config docs/ops/inventory-configs/dealer-com.json --photo-host pictures.dealer.com \
 *     --i-am-authorized-to-read-this-site [--photo-budget 40] [--max-pages 3] [--second-run] [--out <dir>]
 *
 * Exit codes: 0 the run ended (whatever its state; read the summary), 2 bad arguments, 3 the site refused (challenge,
 * access denied, robots.txt) and the script stopped there, 130 stopped with Ctrl-C.
 */

export interface DryRunOptions {
  /** The dealership website's address, https. */
  site: string;
  /** A website_json config file (docs/ops/inventory-configs/...). */
  configFile: string;
  /** Hosts photos may be fetched from besides the site's own (the photoHosts rule). */
  photoHosts: string[];
  /** The photoFetchesPerRun rule. */
  photoBudget: number;
  /** Caps the listing pages read, for a short trial. */
  maxPages?: number;
  secondRun: boolean;
  outDir: string;
}

/**
 * Not reachable from the command line: only test/dev.inventory-live-dryrun.test.ts passes this, to run the script
 * against its loopback fixture site without real waits. Each field is handed to the product's own test seam.
 */
export interface DryRunTestOnly {
  /** Merged into createSafeFetcher's options (the fetcher's own test token goes here). */
  cloudFetcher?: Partial<SafeFetcherOptions>;
  /** Merged into the agent's PageFetcher options (its own test token, a headless browser). */
  pageFetcher?: Partial<PageFetcherOptions>;
  /** Lets the source service and this script's own check accept a loopback site address. */
  allowTestHosts?: boolean;
  /** The sync's and the fetcher's clock (the polite delays then cost no wall time). */
  clock?: Clock;
  /** Seconds between progress lines. */
  progressEveryMs?: number;
  print?: (line: string) => void;
}

export interface DryRunSummary {
  site: string;
  startedAt: string;
  commit: string;
  configFile: string;
  rules: { photoHosts: string[]; photoFetchesPerRun: number; minDelayMs: number; maxPages: number | null };
  stoppedBecause: string | null;
  preview: { result: string; code: string | null; reason: string | null; sampleVehicles: number; wouldImport: number; candidates: number; pagesFetched: number } | null;
  firstRun: RunSummary | null;
  secondRun: RunSummary | null;
  database: {
    vehicles: number;
    byCondition: Record<string, number>;
    withPrice: number;
    withMileage: number;
    withSourceUrl: number;
    withPhoto: number;
    photosStored: number;
    duplicateVins: string[];
    candidates: Record<string, { count: number; examples: { id: string; reason: string }[] }>;
  } | null;
  planner: { byState: Record<string, number>; holdCodes: Record<string, number> } | null;
  agent: { requests: { document: number; image: number }; bytes: number; failures: Record<string, number>; statuses: Record<string, number> };
  memory: { nodePeakRssMib: number; processTreePeakMib: number | null; note: string };
  wallSeconds: number;
}

export interface RunSummary {
  runId: string;
  state: string;
  complete: boolean;
  errorCode: string | null;
  errorDetail: string | null;
  counts: Record<string, number>;
  wallSeconds: number;
  agentRequests: { document: number; image: number };
  agentBytes: number;
}

/** A refusal by the site: the script stops at the first one. */
const REFUSALS = new Set(['BLOCKED_BY_SITE', 'CHALLENGE_PAGE', 'ACCESS_DENIED', 'AUTH_REQUIRED', 'ROBOTS_DISALLOWED', 'ROBOTS_UNREADABLE', 'RATE_LIMITED']);
const MIN_DELAY_MS = 2000;
const MIB = 1024 * 1024;

class UsageError extends Error {}

const USAGE = `usage: npx tsx scripts/dev/inventory-live-dryrun.ts --site https://www.example.com --config <file.json>
         --i-am-authorized-to-read-this-site [--photo-host <host>]... [--photo-budget <n>] [--max-pages <n>]
         [--second-run] [--out <dir>]`;

export function parseArgs(argv: readonly string[], now = new Date()): DryRunOptions {
  let site: string | undefined;
  let configFile: string | undefined;
  let outDir: string | undefined;
  let authorized = false;
  let secondRun = false;
  let photoBudget = 40;
  let maxPages: number | undefined;
  const photoHosts: string[] = [];
  const whole = (name: string, text: string | undefined, min: number): number => {
    if (text === undefined || !/^\d{1,7}$/.test(text) || Number(text) < min) throw new UsageError(`${name} needs a whole number of at least ${min}`);
    return Number(text);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    if (arg === '--site') site = value();
    else if (arg === '--config') configFile = value();
    else if (arg === '--photo-host') photoHosts.push(value());
    else if (arg === '--photo-budget') photoBudget = whole(arg, value(), 0);
    else if (arg === '--max-pages') maxPages = whole(arg, value(), 1);
    else if (arg === '--out') outDir = value();
    else if (arg === '--second-run') secondRun = true;
    else if (arg === '--i-am-authorized-to-read-this-site') authorized = true;
    else throw new UsageError(`unknown argument ${arg}`);
  }
  if (!site) throw new UsageError('--site is required');
  if (!configFile) throw new UsageError('--config is required');
  if (!authorized) {
    throw new UsageError('refusing to start: this reads a real website. Pass --i-am-authorized-to-read-this-site only when the dealership has allowed reading its own public inventory pages.');
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return {
    site,
    configFile,
    photoHosts,
    photoBudget,
    ...(maxPages === undefined ? {} : { maxPages }),
    secondRun,
    outDir: outDir ?? path.join('00_COMMAND_CENTER', 'evidence', `${stamp.slice(0, 10)}-inventory-live-dryrun-${stamp.slice(11)}`),
  };
}

/** The site address as the script accepts it: https, and nothing that points at this machine or a private network. */
function checkedSite(site: string, testOnly: DryRunTestOnly): string {
  let url: URL;
  try {
    url = new URL(site);
  } catch {
    throw new UsageError(`--site is not a web address: ${site}`);
  }
  if (!testOnly.allowTestHosts) {
    if (url.protocol !== 'https:') throw new UsageError('--site must be an https:// address');
    const problem = inventoryAddressProblem(url.href);
    if (problem) throw new UsageError(`--site ${problem}. Only a dealership's public website can be read.`);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') throw new UsageError('--site is the website\'s address only, without a path (https://www.example.com)');
  return url.href;
}

/** The config file, with the two things this script decides: never less than 2 s between requests, and the page cap. */
function loadConfig(file: string, maxPages: number | undefined): { config: Record<string, unknown>; minDelayMs: number } {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new UsageError(`--config cannot be read as JSON: ${file} (${err instanceof Error ? err.message : String(err)})`);
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new UsageError('--config must hold one JSON object');
  const stored = typeof config['minDelayMs'] === 'number' ? config['minDelayMs'] : 0;
  const minDelayMs = Math.max(MIN_DELAY_MS, stored);
  config = { ...config, minDelayMs };
  if (maxPages !== undefined) {
    const own = typeof config['maxPages'] === 'number' ? config['maxPages'] : maxPages;
    config['maxPages'] = Math.min(own, maxPages);
    const pagination = config['pagination'];
    if (pagination !== null && typeof pagination === 'object' && 'maxPages' in pagination) {
      const p = pagination as Record<string, unknown>;
      config['pagination'] = { ...p, maxPages: Math.min(typeof p['maxPages'] === 'number' ? p['maxPages'] : maxPages, maxPages) };
    }
  }
  return { config, minDelayMs };
}

function commitOf(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

/** Resident memory of this process and everything it started, in MiB; null where it cannot be measured cheaply. */
function readProcessTreeMib(): Promise<number | null> {
  if (process.platform === 'linux') return Promise.resolve(readTreeResidentMib());
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress'],
      { encoding: 'utf8', maxBuffer: 32 * MIB, timeout: 20_000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const rows = JSON.parse(stdout) as { ProcessId: number; ParentProcessId: number; WorkingSetSize: number }[];
          const children = new Map<number, number[]>();
          const size = new Map<number, number>();
          for (const row of rows) {
            size.set(row.ProcessId, Number(row.WorkingSetSize) || 0);
            children.set(row.ParentProcessId, [...(children.get(row.ParentProcessId) ?? []), row.ProcessId]);
          }
          let total = 0;
          const seen = new Set<number>();
          const walk = (pid: number) => {
            if (seen.has(pid)) return;
            seen.add(pid);
            total += size.get(pid) ?? 0;
            for (const child of children.get(pid) ?? []) walk(child);
          };
          walk(process.pid);
          resolve(Math.round(total / MIB));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const tally = (into: Record<string, number>, key: string, by = 1): void => {
  into[key] = (into[key] ?? 0) + by;
};

/**
 * Runs the dry run and resolves with its summary (also written to options.outDir). `signal` stops it early: whatever
 * is open is closed and the summary of what was done so far is written.
 */
export async function runDryRun(options: DryRunOptions, testOnly: DryRunTestOnly = {}, signal?: AbortSignal): Promise<DryRunSummary> {
  const print = testOnly.print ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const startedMs = Date.now();
  const site = checkedSite(options.site, testOnly);
  const { config, minDelayMs } = loadConfig(options.configFile, options.maxPages);
  if (!Number.isInteger(options.photoBudget) || options.photoBudget < 0) throw new UsageError('--photo-budget needs a whole number of at least 0');

  const summary: DryRunSummary = {
    site,
    startedAt: new Date(startedMs).toISOString(),
    commit: commitOf(),
    configFile: options.configFile,
    rules: { photoHosts: options.photoHosts, photoFetchesPerRun: options.photoBudget, minDelayMs, maxPages: options.maxPages ?? null },
    stoppedBecause: null,
    preview: null,
    firstRun: null,
    secondRun: null,
    database: null,
    planner: null,
    agent: { requests: { document: 0, image: 0 }, bytes: 0, failures: {}, statuses: {} },
    memory: { nodePeakRssMib: 0, processTreePeakMib: null, note: '' },
    wallSeconds: 0,
  };

  // Closed in reverse order at the end, whatever happened: the agent's loop, the browser, the cloud, the database.
  const closers: (() => Promise<void> | void)[] = [];
  let treePeak: number | null = null;
  let nodePeak = 0;
  const sampleNode = () => {
    nodePeak = Math.max(nodePeak, Math.round(process.memoryUsage().rss / MIB));
  };
  const sampleTree = async () => {
    const tree = await readProcessTreeMib();
    if (tree !== null) treePeak = Math.max(treePeak ?? 0, tree);
  };
  const stopped = () => signal?.aborted === true;

  try {
    // ---- the cloud: a throwaway in-memory database, one tenant, one dealership, one paired device ----
    const db = await openDb({ kind: 'pglite' });
    closers.push(() => db.close());
    await runMigrations(db);
    const cloud: Cloud = { db, config: defaultConfig(generateEd25519()) };
    const tenant = await createTenant(cloud, 'Dry-run tenant');
    const dealership = await createDealership(cloud, tenant['tenant_id'] as string, 'Dry-run dealership');
    const dealershipId = dealership['dealership_id'] as string;
    const staff = principalForUser(await createStaffUser(cloud, { tenantId: tenant['tenant_id'] as string, email: 'dryrun@dreidas.invalid', role: 'tenant_admin', password: randomToken(24) }));
    const deviceKeys = generateEd25519();
    const { code } = await createPairingCode(cloud, staff, { dealershipId, deviceName: 'dry-run box (this PC)' });
    const paired = await pairDevice(cloud, { code, publicKeyPem: deviceKeys.publicKeyPem, agentVersion: 'inventory-live-dryrun' });

    const clock = testOnly.clock;
    const server: CloudServer = await startCloudServer({
      cloud,
      reaperIntervalMs: 0,
      logger: silentLogger,
      inventorySync: {
        // No contact page: this cloud opens no connection to the website itself. Every request is the box's.
        fetcher: (wiring) => createSafeFetcher({ boxTransport: wiring.boxTransport, ...(clock ? { clock } : {}), ...(testOnly.cloudFetcher ?? {}) }),
        ...(clock ? { clock } : {}),
        intervalMs: 0,
        jitterMs: 0,
      },
    });
    const cloudServer = server;
    let serverClosed: Promise<void> | undefined;
    const closeServer = () => (serverClosed ??= cloudServer.close());
    closers.push(closeServer);
    const scheduler = inventorySyncFor(cloud)!;

    // ---- the box's inventory agent: its own key, registered by the worker's own module, then its real poll loop ----
    const stateDir = mkdtempSync(path.join(os.tmpdir(), 'meta-lister-inventory-dryrun-'));
    closers.push(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const key = loadOrCreateAgentKey(stateDir);
    const worker = new CloudClient({
      device_id: paired.device_id,
      tenant_id: paired.tenant_id,
      dealership_id: paired.dealership_id,
      cloud_url: cloudServer.url,
      private_key_pem: deviceKeys.privateKeyPem,
      public_key_pem: deviceKeys.publicKeyPem,
      cloud_signing_public_key_pem: paired.cloud_signing_public_key_pem,
      protocol_version: PROTOCOL_VERSION,
      paired_at: new Date().toISOString(),
    });
    const registered = await new InventoryAgentKeyRegistrar({ file: path.join(stateDir, PUBLIC_KEY_FILE), client: worker, logger: silentLogger }).check();
    if (registered !== 'SENT') throw new Error(`the agent key was not registered (${registered})`);

    // Production: an ordinary headed browser, public addresses only. (A test passes its own allowances here.)
    const fetcher = new PageFetcher({ headless: false, minAvailableMib: 0, ...(testOnly.pageFetcher ?? {}) });
    closers.push(() => fetcher.close());
    const usage = summary.agent;
    const counted: AgentFetcher = {
      fetch: async (request) => {
        const result = await fetcher.fetch(request);
        usage.requests[request.kind] += 1;
        if (result.ok) {
          usage.bytes += Buffer.byteLength(result.body_base64, 'base64');
          tally(usage.statuses, String(result.status));
        } else {
          tally(usage.failures, result.code);
        }
        sampleNode();
        return result;
      },
      get browserOpen() {
        return fetcher.browserOpen;
      },
      get fetchesDone() {
        return fetcher.fetchesDone;
      },
      get lastError() {
        return fetcher.lastError;
      },
    };
    const agent = new InventoryAgent({
      cloud: new AgentCloudClient({ cloudUrl: cloudServer.url, deviceId: paired.device_id, sign: key.sign }),
      fetcher: counted,
      version: 'inventory-live-dryrun',
      backoffMinMs: 200,
      backoffMaxMs: 2000,
    });
    closers.push(() => agent.stop());
    // Ctrl-C: the agent stops asking, the browser closes, and closing the cloud ends a run in flight (ABANDONED).
    const onStop = () => void agent.stop().then(() => fetcher.close()).then(closeServer).catch(() => undefined);
    if (signal?.aborted) onStop();
    signal?.addEventListener('abort', onStop, { once: true });
    closers.push(() => signal?.removeEventListener('abort', onStop));
    agent.start();
    for (let i = 0; cloudServer.boxFetch.lastPollAt(paired.device_id) === null; i++) {
      if (i > 300) throw new Error('the inventory agent did not connect to the in-process cloud within 30 s');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // ---- the source: website_json, collected through the box ----
    const source = await createInventorySource(
      cloud,
      staff,
      {
        dealershipId,
        kind: 'website_json',
        name: 'Dry-run website',
        baseUrl: site,
        authorizationNote: 'Operator dry run: started with --i-am-authorized-to-read-this-site',
        config,
        collector: 'BOX',
        collector_device_id: paired.device_id,
      },
      testOnly.allowTestHosts ? { allowTestHosts: true } : {},
    );
    const sourceId = source['source_id'] as string;
    await setSourceSyncRules(cloud, staff, sourceId, { photoHosts: options.photoHosts, photoFetchesPerRun: options.photoBudget });
    // One ready test-app account and a generous policy, so the planner pass shows what holds each vehicle itself.
    const account = await createAccount(cloud, staff, { deviceId: paired.device_id, displayName: 'Dry-run seller', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: 'dryrun' });
    await setAccountReady(cloud, staff, account['account_id'] as string);
    await setListingPolicy(cloud, staff, dealershipId, { dailyCreateCapPerAccount: 100, rampInitialDailyCap: null, maxOpenListingsPerAccount: 100 });

    print(`Site ${site}  config ${options.configFile}  photo hosts ${options.photoHosts.join(', ') || '(none)'}  photo budget ${options.photoBudget}  gap ${minDelayMs} ms${options.maxPages ? `  page cap ${options.maxPages}` : ''}`);
    print(`Agent browser: ${testOnly.pageFetcher?.headless ? 'headless (test)' : 'headed'}. The page's scripts are never run. Stops at the first refusal.`);

    const refusal = (code: string | null | undefined): boolean => typeof code === 'string' && REFUSALS.has(code);

    // ---- 1. the website test ----
    if (!stopped()) {
      print('\n[1] Test this website (preview, imports nothing) ...');
      const preview = await previewSource(cloud, staff, sourceId, previewOptionsOf(scheduler));
      summary.preview = {
        result: preview.result,
        code: preview.code,
        reason: preview.reason,
        sampleVehicles: preview.summary.vehicles,
        wouldImport: preview.summary.wouldImport,
        candidates: preview.summary.candidates,
        pagesFetched: preview.probe.pagesFetched + preview.sample.pagesFetched,
      };
      print(`    result ${preview.result}${preview.code ? ` (${preview.code})` : ''}: ${preview.summary.vehicles} sample vehicles, ${preview.summary.wouldImport} would import, ${preview.summary.candidates} candidates, ${summary.preview.pagesFetched} requests`);
      if (preview.reason) print(`    reason: ${preview.reason}`);
      if (preview.result === 'BLOCKED' || refusal(preview.code)) summary.stoppedBecause = `the website test was refused: ${preview.code ?? preview.result}`;
      else if (preview.result !== 'SUPPORTED') summary.stoppedBecause = `the website test did not succeed: ${preview.result} ${preview.code ?? ''}`.trim();
    }

    // ---- 2 and 5. sync runs ----
    const syncOnce = async (label: string): Promise<RunSummary> => {
      const at = Date.now();
      const before = { document: usage.requests.document, image: usage.requests.image, bytes: usage.bytes };
      const started = await scheduler.runNow(staff, sourceId);
      const every = testOnly.progressEveryMs ?? 10_000;
      const progress = setInterval(() => {
        void (async () => {
          const vehicles = await db.one<{ n: unknown }>('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealershipId]).catch(() => undefined);
          print(`    ${label}: ${Math.round((Date.now() - at) / 1000)} s, pages fetched ${usage.requests.document - before.document}, photos fetched ${usage.requests.image - before.image}, vehicles so far ${Number(vehicles?.n ?? 0)}`);
          await sampleTree();
        })();
      }, every);
      try {
        await started.finished;
      } finally {
        clearInterval(progress);
      }
      const row = (await db.one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [started.runId]))!;
      const counts = (typeof row['counts'] === 'string' ? JSON.parse(row['counts']) : row['counts']) as Record<string, number>;
      const run: RunSummary = {
        runId: started.runId,
        state: row['state'] as string,
        complete: row['complete'] === true,
        errorCode: (row['error_code'] as string | null) ?? null,
        errorDetail: (row['error_detail'] as string | null) ?? null,
        counts,
        wallSeconds: Math.round((Date.now() - at) / 100) / 10,
        agentRequests: { document: usage.requests.document - before.document, image: usage.requests.image - before.image },
        agentBytes: usage.bytes - before.bytes,
      };
      print(`    ${label}: ${run.state}${run.errorCode ? ` (${run.errorCode})` : ''}, complete ${run.complete}, ${run.wallSeconds} s`);
      print(`    counts ${JSON.stringify(run.counts)}`);
      print(`    agent requests: ${run.agentRequests.document} documents, ${run.agentRequests.image} images, ${run.agentBytes} bytes`);
      if (run.errorDetail) print(`    detail: ${run.errorDetail.split('\n')[0]}`);
      return run;
    };

    if (summary.stoppedBecause === null && !stopped()) {
      print('\n[2] One full sync run ...');
      summary.firstRun = await syncOnce('run 1');
      if (refusal(summary.firstRun.errorCode)) summary.stoppedBecause = `the site refused during the run: ${summary.firstRun.errorCode}`;
    }

    // ---- 3. what is in the database ----
    if (summary.firstRun !== null) {
      const vehicles = await db.query(
        `SELECT v.vin, v.stock_number, v.year, v.make, v.model, v.trim, v.condition, v.price_cents, v.mileage, v.source_url,
                (SELECT count(*) FROM vehicle_photos p WHERE p.vehicle_id = v.vehicle_id AND p.retired_at IS NULL) AS photos
           FROM vehicles v WHERE v.dealership_id = $1 ORDER BY v.created_at, v.vehicle_id`,
        [dealershipId],
      );
      const byCondition: Record<string, number> = {};
      const vins: Record<string, number> = {};
      for (const v of vehicles) {
        tally(byCondition, (v['condition'] as string | null) ?? 'not shown');
        tally(vins, String(v['vin']).toUpperCase());
      }
      const candidateRows = await db.query('SELECT vin, stock_number, source_key, issues FROM inventory_candidates WHERE source_id = $1 ORDER BY source_key', [sourceId]);
      const candidates: Record<string, { count: number; examples: { id: string; reason: string }[] }> = {};
      for (const row of candidateRows) {
        const issues = (typeof row['issues'] === 'string' ? JSON.parse(row['issues']) : row['issues']) as { code: string; field?: string; detail?: string }[];
        for (const issue of issues.length > 0 ? issues : [{ code: 'NO_ISSUE_RECORDED' }]) {
          const group = (candidates[issue.code] ??= { count: 0, examples: [] });
          group.count += 1;
          if (group.examples.length < 5) {
            group.examples.push({ id: String(row['vin'] ?? row['stock_number'] ?? row['source_key']), reason: [issue.code, issue.field, issue.detail].filter(Boolean).join(': ').slice(0, 300) });
          }
        }
      }
      summary.database = {
        vehicles: vehicles.length,
        byCondition,
        withPrice: vehicles.filter((v) => Number(v['price_cents']) > 0).length,
        withMileage: vehicles.filter((v) => v['mileage'] !== null).length,
        withSourceUrl: vehicles.filter((v) => v['source_url']).length,
        withPhoto: vehicles.filter((v) => Number(v['photos']) > 0).length,
        photosStored: vehicles.reduce((sum, v) => sum + Number(v['photos']), 0),
        duplicateVins: Object.entries(vins).filter(([, n]) => n > 1).map(([vin]) => vin),
        candidates,
      };
      const d = summary.database;
      print('\n[3] In the database:');
      print(`    vehicles ${d.vehicles}  by condition ${JSON.stringify(d.byCondition)}`);
      print(`    with price ${d.withPrice}, with mileage ${d.withMileage}, with source_url ${d.withSourceUrl}, with at least one photo ${d.withPhoto} (${d.photosStored} photos stored)`);
      print(`    duplicate VINs: ${d.duplicateVins.length === 0 ? 'none' : d.duplicateVins.join(', ')}`);
      print(`    candidates (records that did not become vehicles): ${candidateRows.length}`);
      for (const [issue, group] of Object.entries(candidates)) {
        print(`      ${issue}: ${group.count}`);
        for (const example of group.examples) print(`        ${example.id}  ${example.reason}`);
      }
      mkdirSync(options.outDir, { recursive: true });
      const columns = ['vin', 'stock_number', 'year', 'make', 'model', 'trim', 'condition', 'price_cents', 'mileage', 'photos', 'source_url'] as const;
      const header = ['vin', 'stock', 'year', 'make', 'model', 'trim', 'condition', 'price_cents', 'mileage', 'photos', 'source_url'];
      writeFileSync(path.join(options.outDir, 'vehicles.csv'), [header.join(','), ...vehicles.map((v) => columns.map((c) => csvCell(v[c])).join(','))].join('\n') + '\n');

      // ---- 4. one planner pass ----
      if (!stopped()) {
        await planListings(cloud, dealershipId, new Date((clock ?? { now: Date.now }).now()));
        const plans = await db.query('SELECT state, hold_reasons FROM listing_plans WHERE dealership_id = $1', [dealershipId]);
        const byState: Record<string, number> = {};
        const holdCodes: Record<string, number> = {};
        for (const plan of plans) {
          tally(byState, plan['state'] as string);
          const reasons = (typeof plan['hold_reasons'] === 'string' ? JSON.parse(plan['hold_reasons']) : plan['hold_reasons']) as string[];
          if (plan['state'] === 'HELD') for (const reason of reasons) tally(holdCodes, reason);
        }
        summary.planner = { byState, holdCodes };
        print('\n[4] One listing planner pass (test-app account, nothing is posted):');
        print(`    plans by state ${JSON.stringify(byState)}  hold codes ${JSON.stringify(holdCodes)}`);
      }
    }

    if (options.secondRun && summary.stoppedBecause === null && summary.firstRun !== null && !stopped()) {
      print('\n[5] Second sync run (an unchanged site should create and update nothing, apart from deferred photos) ...');
      summary.secondRun = await syncOnce('run 2');
      print(`    created ${summary.secondRun.counts['created'] ?? 0}, updated ${summary.secondRun.counts['updated'] ?? 0}, photo requests ${summary.secondRun.agentRequests.image}`);
      if (refusal(summary.secondRun.errorCode)) summary.stoppedBecause = `the site refused during the second run: ${summary.secondRun.errorCode}`;
    }
    if (stopped() && summary.stoppedBecause === null) summary.stoppedBecause = 'stopped by the operator';

    sampleNode();
    await sampleTree();
  } finally {
    for (const close of closers.reverse()) await Promise.resolve(close()).catch(() => undefined);
  }

  summary.memory = {
    nodePeakRssMib: nodePeak,
    processTreePeakMib: treePeak,
    note:
      treePeak === null
        ? 'process tree not measured on this platform; nodePeakRssMib is this Node process only (cloud, database and agent together, without the browser)'
        : 'processTreePeakMib is this Node process (cloud, database and agent together) plus the browser it started, sampled every 10 s during the runs',
  };
  summary.wallSeconds = Math.round((Date.now() - startedMs) / 100) / 10;
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(path.join(options.outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  print(`\n[6] Memory: Node process peak ${summary.memory.nodePeakRssMib} MiB; with the browser's processes ${treePeak === null ? 'not measured' : `${treePeak} MiB`}.`);
  print(`Agent in total: ${summary.agent.requests.document} documents, ${summary.agent.requests.image} images, ${summary.agent.bytes} bytes; statuses ${JSON.stringify(summary.agent.statuses)}; failures ${JSON.stringify(summary.agent.failures)}`);
  if (summary.stoppedBecause) print(`STOPPED: ${summary.stoppedBecause}. Nothing was retried.`);
  print(`Wall time ${summary.wallSeconds} s. Written: ${path.join(options.outDir, 'summary.json')}${summary.firstRun ? ` and ${path.join(options.outDir, 'vehicles.csv')}` : ''}`);
  return summary;
}

async function main(): Promise<void> {
  let options: DryRunOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    process.exit(2);
  }
  const stop = new AbortController();
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.error('\nStopping: closing the browser and the cloud (press Ctrl-C again to leave at once) ...');
    stop.abort();
    // A run in flight ends when the cloud server closes; do not wait for the site.
    setTimeout(() => process.exit(130), 15_000).unref();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const summary = await runDryRun(options, {}, stop.signal);
    process.exit(interrupted ? 130 : summary.stoppedBecause?.includes('refused') ? 3 : 0);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n\n${USAGE}`);
      process.exit(2);
    }
    console.error(`inventory-live-dryrun failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
