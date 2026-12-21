import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { startHttpServer } from '../../src/shared/http.js';
import { serveDealerSite, type DealerSite } from '../../test/helpers/dealer-site.js';
import { createFaultProxy, type FaultProxy } from '../../test/helpers/fault-proxy.js';
import { killProcessTree } from '../../test/helpers/proc-tree.js';
import { DISCOVERY_PHOTO_HOST, DISCOVERY_SITE_HOST, MARKER_FILE, processAlive, refuseUnignoredRepoDir, REPO, SITES, sleep, STATE_FILE, StepFailure, TSX, type SiteName, type StackState } from './lib.js';

// "staging.ts up": starts and supervises one disposable staging stack on this PC (STAGING ONLY, testmarket only):
//   - the staging cloud (scripts/staging/cloud.ts) on file-backed PGlite in <dir>/cloud, restartable on the same port
//   - testmarket (src/testmarket/main.ts), with a fault proxy in front of it for the recovery drill
//   - the fixture dealer websites from test/fixtures/dealer-sites/, each under its own *.test host name
//   - the worker (src/worker/main.ts run) once the drill has paired it; killable and restartable on request
// Every port is random and every server listens on 127.0.0.1 only. The control port answers only with the random
// token from <dir>/stack.json. It runs until "staging.ts down" or Ctrl-C.

const LISTINGS_POST = /^\/listings$/;
const INBOX_PAGE = /^\/inbox$/;
const secret = (bytes = 18) => randomBytes(bytes).toString('base64url');

interface Proc {
  child: ChildProcess;
  log: string;
}

export async function up(dir: string, reset: boolean): Promise<void> {
  prepareDir(dir, reset);
  const logsDir = path.join(dir, 'logs');
  const workerDir = path.join(dir, 'worker');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(workerDir, { recursive: true });
  writeFileSync(path.join(dir, MARKER_FILE), 'This folder holds a disposable Dreidas staging stack (scripts/staging/). Safe to delete after "down".\n');
  const runs: Record<string, number> = {};
  const logFile = (name: string) => path.join(logsDir, `${name}-${(runs[name] = (runs[name] ?? 0) + 1)}.log`);

  const sites = {} as Record<SiteName, DealerSite>;
  for (const [name, site] of Object.entries(SITES) as [SiteName, (typeof SITES)[SiteName]][]) {
    sites[name] = await serveDealerSite(path.join(REPO, 'test', 'fixtures', 'dealer-sites', site.folder), { host: site.host });
  }
  // The fixture has no media files: its photos are a few bytes of text served as image/jpeg (as in the sync tests).
  for (let i = 1; i <= 9; i++) {
    for (let n = 1; n <= 9; n++) sites.ridgeline.replacePage(`/media/inventory/RM100${i}/${n}.jpg`, `synthetic photo RM100${i}/${n}`, 'image/jpeg');
  }
  // DISCOVERY profile (scripts/discovery/discovery.ts): four salespeople, a generated ~300-vehicle synthetic website
  // and a seed route on the cloud's control port. Without STAGING_PROFILE=discovery the stack is the staging stack.
  const discovery = process.env['STAGING_PROFILE'] === 'discovery';
  const extraSites: Record<string, DealerSite> = {};
  if (discovery && process.env['STAGING_DISCOVERY_SITE_DIR']) {
    extraSites['discovery'] = await serveDealerSite(process.env['STAGING_DISCOVERY_SITE_DIR'], { host: DISCOVERY_SITE_HOST });
  }

  const tmToken = secret();
  const tm = await startChild('testmarket', [...TSX, path.join(REPO, 'src', 'testmarket', 'main.ts')], logFile('testmarket'), {
    TESTMARKET_CONTROL_TOKEN: tmToken,
    TESTMARKET_PORT: '0',
    TESTMARKET_HOST: '127.0.0.1',
  }, 'testmarket listening', false);
  const tmProxy: FaultProxy = await createFaultProxy(tm.ready['url'] as string);

  const cloudToken = secret();
  const adminEmail = 'ops@staging.dreidas.test';
  const adminPassword = `stg-${secret()}`;
  const cloudEnv = (port: number) => ({
    STAGING_CLOUD_DIR: path.join(dir, 'cloud'),
    STAGING_CLOUD_PORT: String(port),
    STAGING_CONTROL_TOKEN: cloudToken,
    STAGING_SITE_HOSTS: [...Object.values(SITES).map((s) => s.host), ...(extraSites['discovery'] ? [DISCOVERY_SITE_HOST, DISCOVERY_PHOTO_HOST] : [])].join(','),
    ...(discovery ? { STAGING_SEED_MODULE: path.join(REPO, 'scripts', 'discovery', 'seed.ts') } : {}),
    STAGING_ADMIN_EMAIL: adminEmail,
    STAGING_ADMIN_PASSWORD: adminPassword,
  });
  const cloudArgs = [...TSX, path.join(REPO, 'scripts', 'staging', 'cloud.ts')];
  let cloud = await startChild('cloud', cloudArgs, logFile('cloud'), cloudEnv(0), 'staging cloud ready', true);
  const cloudUrl = cloud.ready['url'] as string;
  const cloudPort = Number(new URL(cloudUrl).port);

  let worker: Proc | null = null;
  const startWorker = (): { started: boolean; pid: number } => {
    if (worker && worker.child.exitCode === null) return { started: false, pid: worker.child.pid! };
    if (!existsSync(path.join(workerDir, 'identity.json'))) throw new StepFailure('the worker is not paired', 'the pair step has not run', 'run the drill');
    const log = logFile('worker');
    const out = createWriteStream(log);
    const guard: Record<string, string> = process.env['DREIDAS_LOCK_ROOT'] ? {} : { META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1' };
    // Discovery profile on Linux: the worker's development profile guard is refused outside test runs
    // (src/worker/profile_guard.ts), and a laptop has no root-provisioned lock root, so this one worker runs as a test run.
    if (discovery && !process.env['DREIDAS_LOCK_ROOT'] && process.platform === 'linux') guard['NODE_ENV'] = 'test';
    const child = spawn(process.execPath, [...TSX, path.join(REPO, 'src', 'worker', 'main.ts'), 'run', '--data-dir', workerDir, '--headless', 'true'], {
      cwd: REPO,
      env: { ...process.env, ...guard, META_LISTER_POLL_MS: '200', META_LISTER_HEARTBEAT_MS: '1000', META_LISTER_LEASE_MARGIN_MS: '500' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32',
    });
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    worker = { child, log };
    return { started: true, pid: child.pid! };
  };
  const killWorker = async (): Promise<number | null> => {
    const w = worker;
    worker = null;
    if (!w || w.child.exitCode !== null) return null;
    const exited = new Promise((resolve) => w.child.once('exit', resolve));
    killTree(w.child.pid!);
    await Promise.race([exited, sleep(15_000)]);
    return w.child.pid!;
  };
  const stopWorker = async (): Promise<void> => {
    const w = worker;
    worker = null;
    if (!w || w.child.exitCode !== null) return;
    const exited = new Promise((resolve) => w.child.once('exit', resolve));
    w.child.send({ cmd: 'stop' });
    await Promise.race([exited, sleep(20_000)]);
    if (w.child.exitCode === null) killTree(w.child.pid!);
  };
  const stopCloud = async (): Promise<void> => {
    const c = cloud.proc.child;
    if (c.exitCode !== null) return;
    const exited = new Promise((resolve) => c.once('exit', resolve));
    c.send({ cmd: 'stop' });
    await Promise.race([exited, sleep(20_000)]);
    if (c.exitCode === null) killTree(c.pid!);
  };

  const controlToken = secret();
  let shuttingDown = false;
  const state: StackState = {
    version: 1,
    ready: false,
    pid: process.pid,
    dir,
    started_at: new Date().toISOString(),
    control_url: '',
    control_token: controlToken,
    cloud_url: cloudUrl,
    cloud_control_url: cloud.ready['control_url'] as string,
    cloud_control_token: cloudToken,
    testmarket_url: tm.ready['url'] as string,
    testmarket_control_token: tmToken,
    marketplace_url: tmProxy.url,
    sites: Object.fromEntries(Object.entries(sites).map(([name, site]) => [name, `${site.origin}/`])) as Record<SiteName, string>,
    extra_sites: Object.fromEntries(Object.entries(extraSites).map(([name, site]) => [name, `${site.origin}/`])),
    admin_email: adminEmail,
    admin_password: adminPassword,
    tenant_name: discovery ? 'Ridgeline Motor Group (synthetic demo)' : 'Ridgeline Motor Group (staging)',
    dealership_name: discovery ? 'Ridgeline Motors (synthetic demo)' : 'Ridgeline Motors (staging)',
    device_name: discovery ? 'demo-box-1' : 'staging-box-1',
    salespeople: discovery
      ? [
          { handle: 'casey.demo', name: 'Casey Demo', password: `tm-${secret(12)}` },
          { handle: 'jordan.demo', name: 'Jordan Demo', password: `tm-${secret(12)}` },
          { handle: 'riley.demo', name: 'Riley Demo', password: `tm-${secret(12)}` },
          { handle: 'morgan.demo', name: 'Morgan Demo', password: `tm-${secret(12)}` },
        ]
      : [
          { handle: 'casey.staging', name: 'Casey Staging', password: `tm-${secret(12)}` },
          { handle: 'jordan.staging', name: 'Jordan Staging', password: `tm-${secret(12)}` },
        ],
    worker_dir: workerDir,
    logs_dir: logsDir,
  };
  const save = () => writeFileSync(path.join(dir, STATE_FILE), JSON.stringify(state, null, 2), { mode: 0o600 });

  const shutdown = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    state.ready = false;
    save();
    await stopWorker();
    await stopCloud();
    killTree(tm.proc.child.pid!);
    await tmProxy.close();
    for (const site of [...Object.values(sites), ...Object.values(extraSites)]) await site.close();
    await controlServer.close();
    console.log('staging stack stopped');
    process.exit(code);
  };

  const routes: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    'GET /status': async () => ({
      cloud: { pid: cloud.proc.child.pid, alive: cloud.proc.child.exitCode === null, url: state.cloud_url, log: cloud.proc.log },
      worker: worker ? { pid: worker.child.pid, alive: worker.child.exitCode === null, log: worker.log } : null,
      testmarket: { pid: tm.proc.child.pid, alive: tm.proc.child.exitCode === null },
    }),
    'POST /worker/start': async () => startWorker(),
    'POST /worker/kill': async () => ({ killed: await killWorker() }),
    'POST /worker/stop': async () => {
      await stopWorker();
      return { stopped: true };
    },
    'POST /cloud/restart': async () => {
      await stopCloud();
      cloud = await startChild('cloud', cloudArgs, logFile('cloud'), cloudEnv(cloudPort), 'staging cloud ready', true);
      state.cloud_control_url = cloud.ready['control_url'] as string;
      save();
      return { url: cloud.ready['url'], control_url: state.cloud_control_url, migrations_applied: cloud.ready['migrations_applied'] };
    },
    'POST /faults/hold-create': async () => {
      tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'hold_after_upstream', times: 1 });
      return { added: true };
    },
    // DISCOVERY: every inbox page load is cut off before it reaches testmarket, so a read fails (scripts/discovery).
    'POST /faults/drop-inbox': async () => {
      tmProxy.add({ method: 'GET', path: INBOX_PAGE, mode: 'drop_before_upstream', times: 50 });
      return { added: true };
    },
    'POST /faults/clear': async () => {
      tmProxy.clear();
      return { cleared: true };
    },
    'GET /faults/hits': async () => tmProxy.hits(),
    'POST /down': async () => {
      setTimeout(() => void shutdown(0), 50);
      return { stopping: true };
    },
  };

  const controlServer = await startHttpServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const given = Buffer.from(String(req.headers['x-staging-token'] ?? ''));
      const want = Buffer.from(controlToken);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return send(401, { error: 'UNAUTHORIZED' });
      const route = routes[`${req.method} ${(req.url ?? '/').split('?')[0]}`];
      if (!route) return send(404, { error: 'NOT_FOUND' });
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const text = Buffer.concat(chunks).toString('utf8');
        send(200, await route(text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)));
      } catch (err) {
        send(err instanceof StepFailure ? 409 : 500, { error: (err as Error).message });
      }
    },
    { host: '127.0.0.1', port: 0 },
  );
  state.control_url = controlServer.url;
  state.ready = true;
  save();

  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  tm.proc.child.once('exit', () => {
    if (!shuttingDown) {
      console.error('testmarket stopped unexpectedly; stopping the staging stack');
      void shutdown(1);
    }
  });
  console.log(`staging stack ready in ${dir} (testmarket only; nothing here touches a real machine or Facebook)`);
  console.log(`  cloud      ${state.cloud_url}   (dashboard: ${state.cloud_url}/admin/login, admin ${adminEmail}; password in ${STATE_FILE})`);
  console.log(`  testmarket ${state.testmarket_url}   (the worker uses it through ${state.marketplace_url})`);
  console.log(`  website    ${state.sites.ridgeline}   (fixture; resolved to 127.0.0.1 by the staging cloud only)`);
  console.log(`  logs       ${logsDir}`);
  console.log(`Next: node --import tsx scripts/staging/staging.ts drill --dir "${dir}"`);
}

/** The folder must be new or empty; --reset empties one that an earlier staging stack (and only one) left behind. */
function prepareDir(dir: string, reset: boolean): void {
  refuseUnignoredRepoDir(dir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    return;
  }
  const entries = readdirSync(dir);
  if (entries.length === 0) return;
  const ours = entries.includes(MARKER_FILE);
  if (ours && existsSync(path.join(dir, STATE_FILE))) {
    try {
      const old = JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8')) as StackState;
      if (old.ready && processAlive(old.pid)) {
        throw new StepFailure(
          `a staging stack is already running in ${dir} (pid ${old.pid})`,
          'each folder holds one stack; "up" was started twice',
          `use that stack, or stop it first: node --import tsx scripts/staging/staging.ts down --dir "${dir}"`,
        );
      }
    } catch (err) {
      if (err instanceof StepFailure) throw err;
    }
  }
  if (!ours) {
    throw new StepFailure(
      `${dir} is not empty and is not a staging folder`,
      'the --dir option points at an existing folder with other files',
      'pass a new or empty folder with --dir (staging never deletes files it did not create)',
    );
  }
  if (!reset) {
    throw new StepFailure(
      `${dir} holds an earlier staging stack`,
      'testmarket keeps its data in memory, so an old folder cannot be resumed after "down"',
      `start fresh: node --import tsx scripts/staging/staging.ts up --dir "${dir}" --reset   (or pass a new --dir)`,
    );
  }
  for (const entry of entries) rmSync(path.join(dir, entry), { recursive: true, force: true });
}

interface Started {
  proc: Proc;
  ready: Record<string, unknown>;
}

/** Spawns a node child, sends its output to `log`, and resolves with its first JSON stdout line whose msg is `readyMsg`. */
function startChild(name: string, args: string[], log: string, env: Record<string, string>, readyMsg: string, ipc: boolean): Promise<Started> {
  const out = createWriteStream(log);
  const child = spawn(process.execPath, args, {
    cwd: REPO,
    env: { ...process.env, ...env },
    stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  });
  child.stderr!.pipe(out);
  return new Promise((resolve, reject) => {
    let buffer = '';
    let done = false;
    const timer = setTimeout(() => fail(new Error(`${name} did not start within 60 s; see ${log}`)), 60_000);
    const fail = (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child.pid!);
      reject(err);
    };
    child.stdout!.on('data', (chunk: Buffer) => {
      out.write(chunk);
      if (done) return;
      buffer += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed['msg'] === readyMsg) {
            done = true;
            clearTimeout(timer);
            resolve({ proc: { child, log }, ready: parsed });
            return;
          }
        } catch {
          // a partial or non-JSON line
        }
      }
    });
    child.once('exit', (code) => fail(new Error(`${name} exited with code ${code} before it was ready; see ${log}`)));
  });
}

function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else killProcessTree(pid);
  } catch {
    // already gone
  }
}
