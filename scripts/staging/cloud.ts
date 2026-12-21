import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultConfig, type Cloud } from '../../src/cloud/context.js';
import { openDb } from '../../src/cloud/db/db.js';
import { runMigrations } from '../../src/cloud/db/migrate.js';
import { probeSite } from '../../src/cloud/inventory/extract/probe/index.js';
import { createSafeFetcher } from '../../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../../src/cloud/inventory/fetch/test-only.js';
import { startCloudServer } from '../../src/cloud/server.js';
import { planListings } from '../../src/cloud/services/listing-planner/index.js';
import { createStaffUser } from '../../src/cloud/services/tenancy.js';
import { generateEd25519, type KeyPairPem } from '../../src/shared/crypto.js';
import { startHttpServer } from '../../src/shared/http.js';
import { createLogger } from '../../src/shared/log.js';
import { fixtureResolver } from './lib.js';

// STAGING ONLY cloud process, started and restarted by scripts/staging/supervisor.ts. Unlike src/cloud/main.ts (the
// pilot cloud) it runs inventory sync, with a safe fetcher whose stub resolver maps the fixture sites' *.test names to
// 127.0.0.1. That needs the test-only loopback permission (LOOPBACK_FOR_TESTS): this file is a test harness, like the
// test/ folder, it is never shipped (ops/release/make-release.ts lists what a release holds), and fixtureResolver
// refuses any name outside the reserved .test domain (test/e2e.onboarding.test.ts checks it). It also serves a small
// control port on 127.0.0.1, guarded by a random token, for the two drill steps the pilot cloud has no route for yet:
// probing a website and planning listings now. Pilot cloud staff cannot do either until they are wired into main.ts.
// Env: STAGING_CLOUD_DIR, STAGING_CLOUD_PORT (0 = any), STAGING_CONTROL_TOKEN, STAGING_SITE_HOSTS (comma list),
//   STAGING_ADMIN_EMAIL + STAGING_ADMIN_PASSWORD (the first platform admin, created once),
//   STAGING_SEED_MODULE (discovery profile only: the module behind POST /seed).
// Prints one JSON line {"msg":"staging cloud ready",...} on stdout when it serves. IPC {cmd:'stop'} stops it cleanly.
const env = process.env;
const dir = path.resolve(env['STAGING_CLOUD_DIR'] ?? 'staging-cloud');
const controlToken = env['STAGING_CONTROL_TOKEN'] ?? '';
if (controlToken.length < 16) {
  console.error('STAGING_CONTROL_TOKEN must be at least 16 characters');
  process.exit(2);
}
mkdirSync(dir, { recursive: true });
const logger = createLogger({ svc: 'staging-cloud' });

const db = await openDb({ kind: 'pglite', dataDir: path.join(dir, 'pglite') });
const applied = await runMigrations(db);
const keyFile = path.join(dir, 'lease-signing-key.json');
let signingKey: KeyPairPem;
if (existsSync(keyFile)) signingKey = JSON.parse(readFileSync(keyFile, 'utf8')) as KeyPairPem;
else {
  signingKey = generateEd25519();
  writeFileSync(keyFile, JSON.stringify(signingKey), { mode: 0o600 });
}
const cloud: Cloud = { db, config: defaultConfig(signingKey) };

const email = env['STAGING_ADMIN_EMAIL'];
const password = env['STAGING_ADMIN_PASSWORD'];
if (email && password && !(await db.one("SELECT 1 FROM staff_users WHERE role = 'platform_admin' LIMIT 1"))) {
  await createStaffUser(cloud, { tenantId: null, email, role: 'platform_admin', password });
  logger.log('info', 'staging platform admin created', { email });
}

// Only reserved *.test fixture names resolve, all to 127.0.0.1; fixtureResolver refuses any other name at start.
const fetcher = createSafeFetcher({
  contactUrl: 'https://dreidas.example/inventory-bot',
  resolver: fixtureResolver((env['STAGING_SITE_HOSTS'] ?? '').split(',').filter(Boolean)),
  allowLoopbackForTests: LOOPBACK_FOR_TESTS,
  totalTimeoutMs: 5000,
  // Discovery profile: the shortest gap between two requests to one host the fetcher allows (1 s; default 2 s), so the
  // first sync of the synthetic site's ~240 vehicle pages takes about four minutes.
  ...(env['STAGING_PROFILE'] === 'discovery' ? { minHostIntervalMs: 1000 } : {}),
});

const server = await startCloudServer({
  cloud,
  port: Number(env['STAGING_CLOUD_PORT'] ?? 0),
  host: '127.0.0.1',
  reaperIntervalMs: 1000,
  logger,
  inventorySync: { fetcher, intervalMs: 0, jitterMs: 0 },
  // Discovery profile: every ready account's inbox is read every 5 minutes, as the pilot's scheduled inbox sync does.
  ...(env['STAGING_SEED_MODULE'] ? { inboxSchedule: { intervalMs: 5 * 60_000 } } : {}),
});

// Set only by the supervisor's discovery profile (STAGING_PROFILE=discovery); the staging stack has no /seed route.
const seedModule = env['STAGING_SEED_MODULE'] ? pathToFileURL(path.resolve(env['STAGING_SEED_MODULE'])).href : null;

const authorized = (req: IncomingMessage): boolean => {
  const given = Buffer.from(String(req.headers['x-staging-token'] ?? ''));
  const want = Buffer.from(controlToken);
  return given.length === want.length && timingSafeEqual(given, want);
};
const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
};
const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const controlServer = await startHttpServer(
  async (req, res) => {
    try {
      if (!authorized(req)) return send(res, 401, { error: 'UNAUTHORIZED' });
      const pathname = (req.url ?? '/').split('?')[0];
      if (req.method === 'POST' && pathname === '/probe') {
        const { site_url } = await readBody(req);
        if (typeof site_url !== 'string') return send(res, 400, { error: 'site_url is required' });
        const report = await probeSite({ fetcher, siteUrl: site_url });
        return send(res, 200, { site_url: report.siteUrl, pages_fetched: report.pagesFetched, notes: report.notes, outcome: report.outcome });
      }
      if (req.method === 'POST' && pathname === '/plan') {
        const { dealership_id } = await readBody(req);
        if (typeof dealership_id !== 'string') return send(res, 400, { error: 'dealership_id is required' });
        const plan = await planListings(cloud, dealership_id);
        // Why held plans wait (for example a new account's daily limit), which the admin API does not show yet.
        const reasons = plan.held.length
          ? await db.query('SELECT plan_id, hold_reasons FROM listing_plans WHERE dealership_id = $1 AND plan_id = ANY($2)', [dealership_id, plan.held])
          : [];
        return send(res, 200, { ...plan, hold_reasons: Object.fromEntries(reasons.map((r) => [r['plan_id'], r['hold_reasons']])) });
      }
      if (req.method === 'POST' && pathname === '/seed' && seedModule) {
        // DISCOVERY profile only (scripts/discovery/seed.ts): writes clearly labelled synthetic history into this
        // disposable database. PGlite allows one process, so the seed runs inside the cloud that owns it.
        const { dealership_id } = await readBody(req);
        if (typeof dealership_id !== 'string') return send(res, 400, { error: 'dealership_id is required' });
        const mod = (await import(seedModule)) as { seedHistory: (c: Cloud, dealershipId: string) => Promise<Record<string, number>> };
        return send(res, 200, await mod.seedHistory(cloud, dealership_id));
      }
      return send(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      logger.log('error', 'staging control request failed', { error: (err as Error).message });
      return send(res, 500, { error: (err as Error).message });
    }
  },
  { host: '127.0.0.1', port: 0 },
);

console.log(JSON.stringify({ msg: 'staging cloud ready', url: server.url, control_url: controlServer.url, migrations_applied: applied.length }));

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await controlServer.close();
  await server.close();
  await db.close();
  process.exit(0);
};
process.on('message', (m: { cmd?: string }) => {
  if (m?.cmd === 'stop') void stop();
});
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
process.on('disconnect', () => void stop());
