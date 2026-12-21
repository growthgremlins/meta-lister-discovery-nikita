import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { explainFetchError, type AdminClient, type Json, type TestmarketControl } from './pilot-api.js';

/**
 * Day-2 demo actions. Each is a call to the cloud's admin API (as the dealership admin) or to testmarket's control API
 * (the simulated buyer). The worker on the box does the real work; nothing here touches the box or the database file.
 */
export interface DemoContext {
  admin: AdminClient;
  tm: TestmarketControl;
  dealershipId: string;
}

export interface VehicleFacts {
  vin: string;
  stockNumber: string;
  year: number;
  make: string;
  model: string;
  trim?: string;
  mileage: number;
  priceUsd: number;
  description?: string;
}

export interface DemoStatus {
  cloud: string;
  testmarket: string;
  devices: { device_id: string; name: string; status: string; last_seen_at: string | null; seconds_since_seen: number | null; stats: Json }[];
  accounts: { account_id: string; external_handle: string; status: string; status_reason: string | null }[];
  jobs: Record<string, number>;
  unknown: { job_id: string; kind: string; failure_reason: string | null }[];
}

const PHOTO_TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // the cloud's per-photo limit
const MAX_TOTAL_BYTES = 70 * 1024 * 1024; // base64 grows by a third; the vehicle request limit is 100 MB
const TERMINAL = new Set(['VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED']);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The vehicle's photos from one folder: .jpg/.jpeg/.png/.webp in name order (photo2 before photo10), at most 20. */
export function readPhotoFolder(dir: string): { file: string; content_type: string; data_base64: string }[] {
  const files = readdirSync(dir)
    .filter((name) => PHOTO_TYPES[path.extname(name).toLowerCase()] !== undefined)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (files.length === 0) throw new Error(`No .jpg, .jpeg, .png or .webp photos in ${dir}`);
  if (files.length > 20) throw new Error(`${files.length} photos in ${dir}; the limit is 20`);
  let total = 0;
  return files.map((file) => {
    const bytes = readFileSync(path.join(dir, file));
    if (bytes.byteLength > MAX_PHOTO_BYTES) throw new Error(`${file} is larger than 10 MB`);
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) throw new Error(`The photos in ${dir} add up to more than 70 MB; use smaller copies`);
    return { file, content_type: PHOTO_TYPES[path.extname(file).toLowerCase()]!, data_base64: bytes.toString('base64') };
  });
}

export async function addVehicle(ctx: DemoContext, facts: VehicleFacts, photosDir: string): Promise<Json> {
  // A second showing (a rehearsal, then the real demo) reuses the dealership's vehicle with the same VIN and stock
  // number (the cloud keeps one per dealership): the first showing retired its listing in section 7, so it can be
  // published again. The cloud stores the VIN trimmed and in capitals and the stock number trimmed.
  const vin = facts.vin.trim().toUpperCase();
  const stockNumber = facts.stockNumber.trim();
  const existing = ((await ctx.admin.call('GET', '/v1/admin/vehicles')) as Json[]).find(
    (v) => v.dealership_id === ctx.dealershipId && v.vin === vin && v.stock_number === stockNumber,
  );
  if (existing) return existing;
  const photos = readPhotoFolder(photosDir);
  return ctx.admin.call('POST', '/v1/admin/vehicles', {
    dealership_id: ctx.dealershipId,
    vin: facts.vin,
    stock_number: facts.stockNumber,
    year: facts.year,
    make: facts.make,
    model: facts.model,
    trim: facts.trim ?? '',
    mileage: facts.mileage,
    price_cents: Math.round(facts.priceUsd) * 100,
    description: facts.description ?? '',
    photos: photos.map(({ content_type, data_base64 }) => ({ content_type, data_base64 })),
  });
}

async function dealershipAccounts(ctx: DemoContext): Promise<Json[]> {
  return ((await ctx.admin.call('GET', '/v1/admin/accounts')) as Json[]).filter((a) => a.dealership_id === ctx.dealershipId && a.status !== 'DISABLED');
}

/** One account by id or testmarket username; without one, the only READY account. */
export async function resolveAccount(ctx: DemoContext, wanted?: string): Promise<Json> {
  const mine = await dealershipAccounts(ctx);
  const list = (rows: Json[]) => rows.map((a) => `${a.account_id} (${a.external_handle}, ${a.status})`).join('; ') || 'none';
  if (wanted) {
    const found = mine.find((a) => a.account_id === wanted || a.external_handle === wanted);
    if (!found) throw new Error(`No account ${wanted}. Accounts: ${list(mine)}`);
    return found;
  }
  const ready = mine.filter((a) => a.status === 'READY');
  if (ready.length !== 1) throw new Error(`Say which account with --account. READY accounts: ${list(ready)}`);
  return ready[0];
}

async function findListing(ctx: DemoContext, listingId: string): Promise<Json> {
  const found = ((await ctx.admin.call('GET', '/v1/admin/listings')) as Json[]).find((l) => l.listing_id === listingId);
  if (!found) throw new Error(`No listing ${listingId}`);
  return found;
}

/**
 * REHEARSAL ONLY, after the TEST FIXTURE sign-in on this PC: marks a new testmarket account ready. It never resumes an
 * account the box paused (login page, security check or wrong account, rule M10): only that salesperson can, by
 * signing in again through the remote sign-in screen, which marks the account READY once the box sees the right user.
 */
export async function markReady(ctx: DemoContext, account: string): Promise<Json> {
  const found = await resolveAccount(ctx, account);
  if (found.platform !== 'testmarket') throw new Error(`ready is only for testmarket TEST accounts in a rehearsal; ${found.account_id} is ${found.platform}.`);
  if (found.status === 'READY') return found;
  if (found.status !== 'PENDING_ENROLLMENT') {
    const reason = found.status_reason ? ` (${found.status_reason})` : '';
    throw new Error(
      `Account ${found.account_id} (${found.external_handle}) is ${found.status}${reason}. Only its salesperson can fix that: they sign in ` +
        'again through the remote sign-in screen, which marks the account READY once the box sees the right user.',
    );
  }
  return ctx.admin.call('POST', `/v1/admin/accounts/${found.account_id}/ready`);
}

export async function publish(ctx: DemoContext, vehicleId: string, account?: string): Promise<{ listing_id: string; job_id: string; created: boolean }> {
  const found = await resolveAccount(ctx, account);
  const r = await ctx.admin.call('POST', '/v1/admin/listings', { account_id: found.account_id, vehicle_id: vehicleId });
  return { listing_id: r.listing.listing_id, job_id: r.job.job_id, created: r.created };
}

/** New price -> new vehicle version -> one update job for that version. */
export async function updatePrice(ctx: DemoContext, listingId: string, priceUsd: number): Promise<{ job_id: string; vehicle_version: number; created: boolean }> {
  const listing = await findListing(ctx, listingId);
  const vehicle = await ctx.admin.call('PATCH', `/v1/admin/vehicles/${listing.vehicle_id}`, { price_cents: Math.round(priceUsd) * 100 });
  const r = await ctx.admin.call('POST', `/v1/admin/listings/${listingId}/update`);
  return { job_id: r.job.job_id, vehicle_version: vehicle.version, created: r.created };
}

/** The simulated outside world: a buyer writes to the seller on testmarket. */
export async function buyerMessage(ctx: DemoContext, listingId: string, buyerName: string, body: string): Promise<{ threadId: string; messageId: string }> {
  const listing = await findListing(ctx, listingId);
  if (!listing.external_listing_id) throw new Error(`Listing ${listingId} is not on testmarket yet (status ${listing.status}).`);
  return ctx.tm.buyerMessage({ listingId: listing.external_listing_id, buyerName, body });
}

export async function syncInbox(ctx: DemoContext, account?: string): Promise<{ job_id: string; created: boolean }> {
  const found = await resolveAccount(ctx, account);
  const r = await ctx.admin.call('POST', `/v1/admin/accounts/${found.account_id}/sync-inbox`);
  return { job_id: r.job.job_id, created: r.created };
}

export async function retire(ctx: DemoContext, listingId: string): Promise<{ job_id: string; created: boolean }> {
  const r = await ctx.admin.call('POST', `/v1/admin/listings/${listingId}/retire`);
  return { job_id: r.job.job_id, created: r.created };
}

export async function leads(ctx: DemoContext): Promise<Json[]> {
  return ctx.admin.call('GET', '/v1/admin/leads');
}

export async function unknownJobs(ctx: DemoContext): Promise<Json[]> {
  return ctx.admin.call('GET', '/v1/admin/jobs?state=UNKNOWN');
}

/** Asks the box to LOOK whether an UNKNOWN job's effect exists. It never repeats the effect. */
export async function reconcile(ctx: DemoContext, jobId: string): Promise<{ job_id: string; created: boolean }> {
  const r = await ctx.admin.call('POST', `/v1/admin/jobs/${jobId}/reconcile`);
  return { job_id: r.job.job_id, created: r.created };
}

export async function waitForJob(
  ctx: DemoContext,
  jobId: string,
  opts: { timeoutMs?: number; pollMs?: number; onChange?: (job: Json) => void } = {},
): Promise<Json> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    const job = await ctx.admin.call('GET', `/v1/admin/jobs/${jobId}`);
    const seen = `${job.state}#${job.attempt_no}#${job.failure_reason ?? ''}`;
    if (seen !== last) {
      last = seen;
      opts.onChange?.(job);
    }
    if (TERMINAL.has(job.state)) return job;
    if (Date.now() > deadline) {
      throw new Error(`Job ${jobId} is still ${job.state}${job.failure_reason ? ` (${job.failure_reason})` : ''} after ${Math.round(timeoutMs / 1000)} s.`);
    }
    await sleep(opts.pollMs ?? 1000);
  }
}

async function probe(url: string): Promise<string> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    return res.ok ? 'ok' : `HTTP ${res.status}`;
  } catch (err) {
    return explainFetchError(err) ?? String(err);
  }
}

export async function status(ctx: DemoContext): Promise<DemoStatus> {
  const cloud = await probe(`${ctx.admin.baseUrl}/healthz`);
  const testmarket = await probe(`${ctx.tm.baseUrl}/login`);
  const devices = ((await ctx.admin.call('GET', '/v1/admin/devices')) as Json[]).filter((d) => d.dealership_id === ctx.dealershipId);
  const jobs = (await ctx.admin.call('GET', '/v1/admin/jobs')) as Json[];
  const counts: Record<string, number> = {};
  for (const job of jobs) counts[job.state] = (counts[job.state] ?? 0) + 1;
  return {
    cloud,
    testmarket,
    devices: devices.map((d) => ({
      device_id: d.device_id,
      name: d.name,
      status: d.status,
      last_seen_at: d.last_seen_at ?? null,
      seconds_since_seen: d.last_seen_at ? Math.round((Date.now() - Date.parse(d.last_seen_at)) / 1000) : null,
      stats: d.last_heartbeat?.stats ?? null,
    })),
    accounts: (await dealershipAccounts(ctx)).map((a) => ({ account_id: a.account_id, external_handle: a.external_handle, status: a.status, status_reason: a.status_reason ?? null })),
    jobs: counts,
    unknown: jobs.filter((j) => j.state === 'UNKNOWN').map((j) => ({ job_id: j.job_id, kind: j.kind, failure_reason: j.failure_reason ?? null })),
  };
}

/**
 * Writes the demo's record to outDir: every job with its events and history, listings, leads, vehicles, devices,
 * accounts and testmarket's ground truth, plus summary.md. With screenshotsDir (screenshots copied from the box), each
 * screenshot's SHA-256 is checked against the hash the worker reported.
 */
export async function collectEvidence(ctx: DemoContext, outDir: string, screenshotsDir?: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const jobs = (await ctx.admin.call('GET', '/v1/admin/jobs')) as Json[];
  const details: Json[] = [];
  for (const job of jobs) details.push(await ctx.admin.call('GET', `/v1/admin/jobs/${job.job_id}`));
  const files: Record<string, unknown> = {
    'jobs.json': details,
    'listings.json': await ctx.admin.call('GET', '/v1/admin/listings'),
    'leads.json': await ctx.admin.call('GET', '/v1/admin/leads'),
    'vehicles.json': await ctx.admin.call('GET', '/v1/admin/vehicles'),
    'devices.json': await ctx.admin.call('GET', '/v1/admin/devices'),
    'accounts.json': await ctx.admin.call('GET', '/v1/admin/accounts'),
    'testmarket-state.json': await ctx.tm.state(),
  };
  for (const [name, data] of Object.entries(files)) writeFileSync(path.join(outDir, name), `${JSON.stringify(data, null, 2)}\n`);

  const shots = details.flatMap((job) => {
    const evidence = job.result?.evidence;
    if (!evidence?.screenshot || !evidence?.sha256) return [];
    return [{ job_id: String(job.job_id), file: path.basename(String(evidence.screenshot).replace(/\\/g, '/')), sha256: String(evidence.sha256) }];
  });
  const checked = shots.map((shot) => {
    if (!screenshotsDir) return { ...shot, check: 'not copied yet' };
    const local = path.join(screenshotsDir, shot.file);
    if (!existsSync(local)) return { ...shot, check: 'MISSING' };
    return { ...shot, check: createHash('sha256').update(readFileSync(local)).digest('hex') === shot.sha256 ? 'OK' : 'MISMATCH' };
  });
  const counts: Record<string, number> = {};
  for (const job of details) counts[job.state] = (counts[job.state] ?? 0) + 1;
  const lines = [
    `# Pilot demo evidence, ${new Date().toISOString()}`,
    '',
    '- External system: **testmarket (owned test app)**. Nothing here says anything about Facebook Marketplace (gates O01/O02 are still unverified).',
    `- Cloud: ${ctx.admin.baseUrl}. testmarket: ${ctx.tm.baseUrl}.`,
    `- Jobs by state: ${Object.entries(counts).map(([state, n]) => `${state} ${n}`).join(', ') || 'none'}.`,
    '',
    '| Job | Kind | State | Attempt | Reason |',
    '|---|---|---|---|---|',
    ...details.map((j) => `| ${j.job_id} | ${j.kind} | ${j.state} | ${j.attempt_no} | ${j.failure_reason ?? ''} |`),
    '',
    '| Screenshot | Job | Hash check |',
    '|---|---|---|',
    ...checked.map((s) => `| ${s.file} | ${s.job_id} | ${s.check} |`),
    '',
    'Raw data: jobs.json (with events and history), listings.json, leads.json, vehicles.json, devices.json, accounts.json, testmarket-state.json.',
  ];
  const summary = path.join(outDir, 'summary.md');
  writeFileSync(summary, `${lines.join('\n')}\n`);
  return summary;
}
