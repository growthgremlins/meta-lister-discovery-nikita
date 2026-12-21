import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findForbiddenImports, runtimeDependencies } from '../ops/release/dist-check.js';
import { MIGRATIONS } from '../src/cloud/db/migrate.js';

/**
 * The path production uses: `npm run build` (tsc -p tsconfig.build.json -> dist/), then plain `node dist/...`
 * with no tsx and only runtime dependencies installed.
 */

const execFileAsync = promisify(execFile);
const root = process.cwd();
const dist = path.join(root, 'dist');
const workerMain = path.join(dist, 'worker', 'main.js');
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning', '--enable-source-maps'];
const ADMIN = { email: 'smoke@dreidas.test', password: 'smoke-admin-password-1' }; // test data only
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'meta-lister-smoke-'));
  rmSync(dist, { recursive: true, force: true });
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'pipe' });
});

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

async function runNode(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [...NODE_FLAGS, ...args], { cwd: root, env, timeout: 60_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

async function call(base: string, method: string, p: string, token?: string, body?: unknown): Promise<Json> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await res.json()) as Json;
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('timed out');
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
}

/** Starts `node dist/cloud/main.js` on a free port with a file-backed PGlite in its own folder. */
async function startCompiledCloud(dataDir: string): Promise<{ child: ChildProcess; url: string; listening: Record<string, unknown> }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLOUD_DATA_DIR: dataDir,
    CLOUD_PORT: '0',
    CLOUD_HOST: '127.0.0.1',
    BOOTSTRAP_ADMIN_EMAIL: ADMIN.email,
    BOOTSTRAP_ADMIN_PASSWORD: ADMIN.password,
  };
  delete env['DATABASE_URL'];
  delete env['CLOUD_SIGNING_KEY_FILE'];
  const child = spawn(process.execPath, [...NODE_FLAGS, path.join(dist, 'cloud', 'main.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: string[] = [];
  let buffered = '';
  const listening = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`cloud did not start:\n${lines.join('\n')}`)), 60_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let nl = buffered.indexOf('\n');
      while (nl >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        lines.push(line);
        try {
          const record = JSON.parse(line) as Record<string, unknown>;
          if (record['msg'] === 'cloud listening' && typeof record['url'] === 'string') {
            clearTimeout(timer);
            resolve(record);
          }
        } catch {
          // not a JSON log line
        }
        nl = buffered.indexOf('\n');
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => lines.push(chunk.toString('utf8')));
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`cloud exited with ${code}:\n${lines.join('\n')}`));
    });
  });
  return { child, url: listening['url'] as string, listening };
}

describe('package scripts', () => {
  it('build compiles with tsconfig.build.json and start:* run the compiled entry points', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['build']).toBe('tsc -p tsconfig.build.json');
    expect(pkg.scripts['start:cloud']).toBe('node --disable-warning=ExperimentalWarning --enable-source-maps dist/cloud/main.js');
    expect(pkg.scripts['start:worker']).toBe('node --disable-warning=ExperimentalWarning --enable-source-maps dist/worker/main.js');
    expect(pkg.scripts['start:testmarket']).toBe('node --enable-source-maps dist/testmarket/main.js');
    expect(pkg.scripts['test:ops']).toBe('vitest run test/build.smoke test/ops.');
  });
});

describe('compiled output', () => {
  it('contains the three entry points and the migration module', () => {
    for (const file of ['worker/main.js', 'cloud/main.js', 'testmarket/main.js', 'cloud/migrations/0001_init.js']) {
      expect(existsSync(path.join(dist, file)), file).toBe(true);
    }
  });

  it('imports only Node built-ins, its own files and runtime dependencies', () => {
    expect(findForbiddenImports(dist, runtimeDependencies(path.join(root, 'package.json')))).toEqual([]);
  });

  it('the import gate catches what would crash after npm ci --omit=dev', () => {
    const fake = path.join(tmp, 'fake', 'dist');
    mkdirSync(fake, { recursive: true });
    writeFileSync(path.join(fake, 'a.js'), "import { x } from './b.js';\nimport pg from 'pg';\nimport { readFileSync } from 'node:fs';\nimport path from 'path';\n");
    writeFileSync(
      path.join(fake, 'b.js'),
      [
        'export const x = 1;',
        "export { y } from '../outside.js';",
        "const v = await import('vitest');",
        "import '../../test/helpers/stack.js';",
        "import { thing } from './missing.js';",
        "import z from '@electric-sql/pglite/worker';",
        '',
      ].join('\n'),
    );
    expect(findForbiddenImports(fake, new Set(['pg', '@electric-sql/pglite'])).sort()).toEqual([
      "dist/b.js: '../../test/helpers/stack.js' points outside dist/",
      "dist/b.js: '../outside.js' points outside dist/",
      "dist/b.js: './missing.js' does not exist in dist/",
      "dist/b.js: 'vitest' is not a runtime dependency",
    ]);
  });
});

describe('compiled worker CLI', () => {
  it('prints its usage and exits 2 without arguments', async () => {
    const r = await runNode([workerMain]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Usage: worker pair ... | worker run [--data-dir <dir>]');
    expect(r.stderr).not.toMatch(/ExperimentalWarning|ERR_MODULE_NOT_FOUND|Cannot find/);
  });

  it('explains what pair needs', async () => {
    const r = await runNode([workerMain, 'pair', '--data-dir', path.join(tmp, 'empty-pair')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Usage: worker pair --cloud <url> --code <pairing code>');
  });

  it('refuses to run before it is paired', async () => {
    const r = await runNode([workerMain, 'run', '--data-dir', path.join(tmp, 'empty-run')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Not paired yet');
  });
});

describe('compiled testmarket', () => {
  it('refuses to start without a control token', async () => {
    const env = { ...process.env };
    delete env['TESTMARKET_CONTROL_TOKEN'];
    const r = await runNode([path.join(dist, 'testmarket', 'main.js')], env);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Set TESTMARKET_CONTROL_TOKEN');
  });
});

describe('compiled cloud + compiled worker', () => {
  it('pair and report a heartbeat, exactly as on the VM', async () => {
    const cloud = await startCompiledCloud(path.join(tmp, 'cloud'));
    let worker: ChildProcess | undefined;
    const workerLog: string[] = [];
    try {
      // A fresh database gets every migration the source registers (0001_init today; later plans append more).
      expect(cloud.listening['migrations_applied']).toEqual(MIGRATIONS.map((m) => m.id));
      expect(cloud.listening['migrations_applied']).toContain('0001_init');
      expect(await (await fetch(`${cloud.url}/healthz`)).json()).toEqual({ ok: true });
      const { token } = await call(cloud.url, 'POST', '/v1/admin/login', undefined, ADMIN);
      const tenant = await call(cloud.url, 'POST', '/v1/admin/tenants', token, { name: 'Smoke Tenant' });
      const dealership = await call(cloud.url, 'POST', '/v1/admin/dealerships', token, { tenant_id: tenant.tenant_id, name: 'Smoke Motors' });
      const { code } = await call(cloud.url, 'POST', '/v1/admin/pairing-codes', token, { dealership_id: dealership.dealership_id, device_name: 'smoke-box' });

      const workerDir = path.join(tmp, 'worker');
      const paired = await runNode([workerMain, 'pair', '--cloud', cloud.url, '--code', code, '--data-dir', workerDir, '--name', 'smoke-box']);
      expect(paired.code, paired.stderr).toBe(0);
      expect(existsSync(path.join(workerDir, 'identity.json'))).toBe(true);

      worker = spawn(process.execPath, [...NODE_FLAGS, workerMain, 'run', '--data-dir', workerDir], {
        cwd: root,
        env: { ...process.env, META_LISTER_POLL_MS: '200', META_LISTER_HEARTBEAT_MS: '500' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      worker.stdout!.on('data', (chunk: Buffer) => workerLog.push(chunk.toString('utf8')));
      worker.stderr!.on('data', (chunk: Buffer) => workerLog.push(chunk.toString('utf8')));

      const device = await waitFor(async () => {
        const devices = (await call(cloud.url, 'GET', '/v1/admin/devices', token)) as Json[];
        return devices.find((d) => d.name === 'smoke-box' && d.last_seen_at && d.agent_version === '0.1.0');
      }, 30_000).catch((err: Error) => {
        throw new Error(`${err.message}; worker log:\n${workerLog.join('')}`);
      });
      expect(device.status).toBe('ACTIVE');
      expect(device.last_heartbeat.stats.host_total_mb).toBeGreaterThan(0);
    } finally {
      if (worker) await stop(worker);
      await stop(cloud.child);
    }
  }, 90_000);
});
