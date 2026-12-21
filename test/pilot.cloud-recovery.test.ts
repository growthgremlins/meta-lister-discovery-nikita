import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/cloud/db/migrate.js';
import { cleanEnv, startEntry, type RunningEntry } from './helpers/entrypoints.js';

/**
 * The pilot's cloud (Option 1) keeps its database in a file-backed PGlite folder. Kill it hard while it is writing,
 * then start it again on the same folder: it must start, apply no migration twice, and still hold every write it
 * answered with success. A hard process kill is not a power cut (the operating system keeps what was written).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const ADMIN = { email: 'recovery@dreidas.test', password: 'recovery-test-password-1' }; // TEST data
// Photo-sized bytes, so each write spends real time in the database (the cloud stores photo bytes as given).
const PHOTO = randomBytes(256 * 1024).toString('base64');
const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-recovery-'));
const env = cleanEnv({ CLOUD_DATA_DIR: dir, CLOUD_PORT: '0', CLOUD_HOST: '127.0.0.1', BOOTSTRAP_ADMIN_EMAIL: ADMIN.email, BOOTSTRAP_ADMIN_PASSWORD: ADMIN.password });
const running: RunningEntry[] = [];

afterAll(async () => {
  for (const entry of running) await entry.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

function listening(entry: RunningEntry): { migrations_applied: string[] } {
  const line = entry.output().split('\n').find((l) => l.includes('"msg":"cloud listening"'));
  return JSON.parse(line!) as { migrations_applied: string[] };
}

async function call(base: string, method: string, p: string, token?: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}

describe('the pilot cloud (file-backed PGlite) after a hard kill in the middle of writes', () => {
  it('starts again on the same folder, applies no migration twice, and keeps every write it acknowledged', async () => {
    const first = await startEntry('src/cloud/main.ts', env, 'cloud listening');
    running.push(first);
    expect(listening(first).migrations_applied).toEqual(MIGRATIONS.map((m) => m.id));
    const token = (await call(first.url, 'POST', '/v1/admin/login', undefined, ADMIN)).json.token as string;
    const tenant = (await call(first.url, 'POST', '/v1/admin/tenants', token, { name: 'Recovery Tenant' })).json;
    const dealership = (await call(first.url, 'POST', '/v1/admin/dealerships', token, { tenant_id: tenant.tenant_id, name: 'Recovery Motors' })).json;

    const acknowledged: string[] = [];
    let n = 0;
    let inFlight = 0;
    let inFlightAtKill = -1;
    // Three writers keep adding vehicles until the cloud is gone. Once eight writes are acknowledged the cloud is killed
    // hard, while the other writers' requests are still being handled.
    const writer = async () => {
      while (inFlightAtKill < 0) {
        const k = ++n;
        const vin = `1M8GDM9AXKP${800000 + k}`;
        inFlight++;
        const r = await call(first.url, 'POST', '/v1/admin/vehicles', token, {
          dealership_id: dealership.dealership_id,
          vin,
          stock_number: `R${k}`,
          year: 2021,
          make: 'Toyota',
          model: 'Corolla',
          trim: 'LE',
          mileage: 1000 + k,
          price_cents: 1_500_000,
          description: 'Recovery test vehicle.',
          photos: [{ content_type: 'image/png', data_base64: PHOTO }],
        }).catch(() => null);
        inFlight--;
        if (!r) return; // the cloud is gone
        if (r.status >= 200 && r.status < 300) acknowledged.push(vin);
        if (acknowledged.length >= 8 && inFlightAtKill < 0) {
          inFlightAtKill = inFlight;
          first.child.kill('SIGKILL');
        }
      }
    };
    await Promise.all([writer(), writer(), writer()]);
    await first.exited;
    expect(acknowledged.length).toBeGreaterThanOrEqual(8);
    expect(inFlightAtKill).toBeGreaterThanOrEqual(1); // the kill came while other writes were still being handled

    const second = await startEntry('src/cloud/main.ts', env, 'cloud listening');
    running.push(second);
    expect(listening(second).migrations_applied).toEqual([]);
    const token2 = (await call(second.url, 'POST', '/v1/admin/login', undefined, ADMIN)).json.token as string;
    const vins = ((await call(second.url, 'GET', '/v1/admin/vehicles', token2)).json as { vin: string }[]).map((v) => v.vin);
    for (const vin of acknowledged) expect(vins, vin).toContain(vin);
  }, 120_000);
});
