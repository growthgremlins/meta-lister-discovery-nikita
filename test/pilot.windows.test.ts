import { execFile, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { cleanEnv, startEntry, waitUntil, within } from './helpers/entrypoints.js';
import { httpsJson, httpsRequest, runPilotCa } from './helpers/pilot-tls.js';
import { killTree } from './helpers/stack.js';

const execFileAsync = promisify(execFile);
const isWindows = process.platform === 'win32';
const PS = ['-NoProfile', '-ExecutionPolicy', 'Bypass'];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A throw-away pilot home on loopback: pilot.json and the testmarket control token. */
function makePilotHome(ports: { cloud: number; testmarket: number }, extra: Record<string, string> = {}): string {
  const home = mkdtempSync(path.join(tmpdir(), 'meta-lister-pilot-'));
  writeFileSync(
    path.join(home, 'pilot.json'),
    JSON.stringify({ lanIp: '127.0.0.1', interfaceAlias: 'Loopback', cloudPort: ports.cloud, testmarketPort: ports.testmarket, adminEmail: 'ops@pilot.test', ...extra }),
  );
  mkdirSync(path.join(home, 'secrets'), { recursive: true });
  writeFileSync(path.join(home, 'secrets', 'testmarket-control-token.txt'), 'windows-test-control-token-123');
  return home;
}

function startSupervisor(home: string, service: 'cloud' | 'testmarket', args: string[], env: NodeJS.ProcessEnv = cleanEnv()) {
  const child = spawn('powershell.exe', [...PS, '-File', path.resolve('scripts/pilot-run.ps1'), '-Service', service, '-PilotHome', home, ...args], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, exited, output: () => out };
}

const readPid = (file: string): number => (existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) || 0 : 0);
const kill = (pid: number) => {
  if (pid <= 0) return;
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
};

/**
 * What a forced stop, a crash or a power cut leaves behind once Windows has reused the number: a pid file that names a
 * live node process which started after the file was written. Returns that process (the caller kills it at the end).
 */
function plantReusedPid(file: string) {
  const reused = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, String(reused.pid));
  const longAgo = new Date(Date.now() - 3_600_000);
  utimesSync(file, longAgo, longAgo);
  return reused;
}

describe.skipIf(!isWindows)('pilot PowerShell scripts (Windows)', () => {
  it('all parse without errors', async () => {
    expect(readdirSync('scripts').filter((name) => name.endsWith('.ps1')).length).toBeGreaterThanOrEqual(2);
    const check =
      "foreach ($f in Get-ChildItem -Path 'scripts' -Filter '*.ps1') { $errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$errs); foreach ($e in $errs) { Write-Output ('{0}:{1} {2}' -f $f.Name, $e.Extent.StartLineNumber, $e.Message) } }";
    const { stdout } = await execFileAsync('powershell.exe', [...PS, '-Command', check], { cwd: process.cwd() });
    expect(stdout.trim()).toBe('');
  });

  it('pilot-run.ps1 ignores a reused pid, restarts testmarket when it dies, and stops after -MaxStarts', async () => {
    const ports = { cloud: await freePort(), testmarket: await freePort() };
    const home = makePilotHome(ports);
    const pidFile = path.join(home, 'logs', 'testmarket.pid');
    const reused = plantReusedPid(pidFile);
    const up = async () => {
      try {
        return (await fetch(`http://127.0.0.1:${ports.testmarket}/login`)).status === 200;
      } catch {
        return false;
      }
    };
    const supervisor = startSupervisor(home, 'testmarket', ['-MaxStarts', '2', '-HealthEverySeconds', '2']);
    try {
      await waitUntil(async () => readPid(pidFile) > 0 && readPid(pidFile) !== reused.pid && (await up()), 60_000, 'testmarket to start');
      const first = readPid(pidFile);
      kill(first);
      await waitUntil(async () => readPid(pidFile) > 0 && readPid(pidFile) !== first && (await up()), 60_000, 'testmarket to be started again');
      kill(readPid(pidFile));
      expect(await within(supervisor.exited, 60_000, 'the supervisor to stop')).toBe(0);
      const log = readFileSync(path.join(home, 'logs', 'testmarket-supervisor.log'), 'utf8');
      expect(log).not.toMatch(/watching the already running pid/);
      expect(reused.exitCode).toBeNull(); // the process that only got the same number was neither adopted nor killed
      expect(log.match(/exited with code/g)).toHaveLength(2);
      // The commit in the log is the checkout's. A `git archive` copy of the code has none (issue #24): 'unknown'.
      const hasCommit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).status === 0;
      expect(log).toMatch(hasCommit ? /started pid \d+ \(code [0-9a-f]{7,}\)/ : /started pid \d+ \(code unknown\)/);
      expect(log).toMatch(/stopping after 2 starts/);
    } finally {
      reused.kill();
      kill(readPid(pidFile));
      if (supervisor.child.exitCode === null) killTree(supervisor.child.pid!);
    }
  }, 180_000);

  it('pilot-run.ps1 refuses to run the pilot from a copy of the code other than appDir', async () => {
    const ports = { cloud: await freePort(), testmarket: await freePort() };
    const home = makePilotHome(ports, { appDir: mkdtempSync(path.join(tmpdir(), 'meta-lister-app-')) });
    const supervisor = startSupervisor(home, 'testmarket', ['-MaxStarts', '1']);
    expect(await within(supervisor.exited, 60_000, 'the supervisor to refuse')).not.toBe(0);
    expect(supervisor.output()).toMatch(/runs its code from/);
    expect(existsSync(path.join(home, 'logs', 'testmarket.pid'))).toBe(false);
  }, 90_000);
});

describe.skipIf(!isWindows)('pilot backups (Windows)', () => {
  it('pilot-backup.ps1 copies the data while the supervised cloud is stopped, keeps the newest N, and restores', async () => {
    const ports = { cloud: await freePort(), testmarket: await freePort() };
    const home = makePilotHome(ports);
    const tls = await runPilotCa(path.join(home, 'cloud', 'tls'), '127.0.0.1');
    const cloudUrl = `https://127.0.0.1:${ports.cloud}`;
    const pidFile = path.join(home, 'cloud', 'cloud.pid');
    const backupsDir = path.join(home, 'backups');
    const healthy = async () => {
      try {
        return (await httpsRequest(`${cloudUrl}/healthz`, { caPem: tls.caPem })).status === 200;
      } catch {
        return false;
      }
    };
    const backup = (args: string[]) =>
      execFileAsync('powershell.exe', [...PS, '-File', path.resolve('scripts/pilot-backup.ps1'), '-PilotHome', home, ...args], { cwd: process.cwd(), env: cleanEnv(), timeout: 180_000 });
    const backups = () => (existsSync(backupsDir) ? readdirSync(backupsDir).filter((name) => name.startsWith('cloud-')).sort() : []);
    const signIn = async () =>
      (await httpsJson(`${cloudUrl}/v1/admin/login`, { caPem: tls.caPem, method: 'POST', body: { email: 'ops@pilot.test', password: 'backup-test-admin-1' } })).json.token as string;
    const vins = async () => ((await httpsJson(`${cloudUrl}/v1/admin/vehicles`, { caPem: tls.caPem, token: await signIn() })).json as { vin: string }[]).map((v) => v.vin).sort();

    // A forced stop, a crash or a power cut left cloud.pid behind and Windows gave its number to another node process.
    // The cloud would refuse to start on it (exit 4), so the supervisor must clear it, and must not adopt that process.
    const reused = plantReusedPid(pidFile);
    const supervisor = startSupervisor(home, 'cloud', ['-HealthEverySeconds', '3'], cleanEnv({ BOOTSTRAP_ADMIN_EMAIL: 'ops@pilot.test', BOOTSTRAP_ADMIN_PASSWORD: 'backup-test-admin-1' }));
    try {
      await waitUntil(healthy, 120_000, 'the supervised cloud');
      expect(reused.exitCode).toBeNull();
      const supervisorLog = readFileSync(path.join(home, 'logs', 'cloud-supervisor.log'), 'utf8');
      expect(supervisorLog).toMatch(/removed a stale cloud\.pid/);
      expect(supervisorLog).not.toMatch(/watching the already running pid/);
      const token = await signIn();
      const api = (method: string, p: string, body?: unknown) => httpsJson(`${cloudUrl}${p}`, { caPem: tls.caPem, method, body, token });
      const tenant = (await api('POST', '/v1/admin/tenants', { name: 'Backup Drill' })).json;
      const dealership = (await api('POST', '/v1/admin/dealerships', { tenant_id: tenant.tenant_id, name: 'Backup Motors' })).json;
      const addVehicle = (vin: string, stock: string) =>
        api('POST', '/v1/admin/vehicles', { dealership_id: dealership.dealership_id, vin, stock_number: stock, year: 2020, make: 'Honda', model: 'Civic', mileage: 1000, price_cents: 1_000_000 });
      expect((await addVehicle('1M8GDM9AXKP000001', 'B1')).status).toBe(201);

      // 1. Backup while the supervised cloud runs: it stops, gets copied, and the supervisor starts it again.
      const before = readPid(pidFile);
      const first = await backup(['-Keep', '2']);
      expect(first.stdout).toMatch(/Backup written: .*cloud-\d{8}-\d{6}-\d{3}/);
      await waitUntil(async () => readPid(pidFile) > 0 && readPid(pidFile) !== before && (await healthy()), 120_000, 'the cloud to come back');
      const backupA = path.join(backupsDir, backups()[0]!);
      for (const file of ['pglite/PG_VERSION', 'lease-signing-key.json', 'tls/ca.key', 'tls/server.crt', 'backup-info.json']) {
        expect(existsSync(path.join(backupA, file)), file).toBe(true);
      }
      expect(existsSync(path.join(backupA, 'cloud.pid'))).toBe(false);
      expect(existsSync(path.join(backupA, 'maintenance.lock'))).toBe(false);
      const savedA = mkdtempSync(path.join(tmpdir(), 'meta-lister-backup-a-'));
      cpSync(backupA, savedA, { recursive: true });

      // 2. A change after backup A, then two more backups: only the newest two remain.
      expect((await addVehicle('1M8GDM9AXKP000002', 'B2')).status).toBe(201);
      await backup(['-Keep', '2']);
      await waitUntil(healthy, 120_000, 'the cloud after the second backup');
      await backup(['-Keep', '2']);
      await waitUntil(healthy, 120_000, 'the cloud after the third backup');
      expect(backups()).toHaveLength(2);
      expect(backups()).not.toContain(path.basename(backupA));

      // 3. Restore drill without touching the running cloud: a second cloud on a copy of backup A (loopback, plain HTTP).
      const drillDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-restore-drill-'));
      cpSync(savedA, drillDir, { recursive: true });
      const drill = await startEntry('src/cloud/main.ts', cleanEnv({ CLOUD_DATA_DIR: drillDir, CLOUD_HOST: '127.0.0.1', CLOUD_PORT: '0' }), 'cloud listening');
      try {
        const login = (await (
          await fetch(`${drill.url}/v1/admin/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'ops@pilot.test', password: 'backup-test-admin-1' }),
          })
        ).json()) as { token: string };
        const restored = (await (await fetch(`${drill.url}/v1/admin/vehicles`, { headers: { authorization: `Bearer ${login.token}` } })).json()) as { vin: string }[];
        expect(restored.map((v) => v.vin)).toEqual(['1M8GDM9AXKP000001']);
      } finally {
        writeFileSync(path.join(drillDir, 'maintenance.lock'), 'drill done');
        await within(drill.exited, 30_000, 'the drill cloud to stop');
      }

      // 4. Real restore of backup A into the supervised cloud: vehicle 2 (added after A) is gone again.
      expect(await vins()).toEqual(['1M8GDM9AXKP000001', '1M8GDM9AXKP000002']);
      const beforeRestore = readPid(pidFile);
      const restore = await backup(['-RestoreFrom', savedA]);
      expect(restore.stdout).toMatch(/Restored .* The data it replaced is in /);
      await waitUntil(async () => readPid(pidFile) > 0 && readPid(pidFile) !== beforeRestore && (await healthy()), 120_000, 'the cloud on the restored data');
      expect(await vins()).toEqual(['1M8GDM9AXKP000001']);
      expect(readdirSync(home).some((name) => name.startsWith('cloud-replaced-'))).toBe(true);
    } finally {
      writeFileSync(path.join(home, 'cloud', 'maintenance.lock'), 'test cleanup');
      await waitUntil(() => !existsSync(pidFile), 30_000, 'the cloud to stop').catch(() => undefined);
      kill(readPid(pidFile));
      reused.kill();
      if (supervisor.child.exitCode === null) killTree(supervisor.child.pid!);
    }
  }, 600_000);
});
