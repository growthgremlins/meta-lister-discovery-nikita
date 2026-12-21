// SIMULATED, testmarket only: the assistant configuration admin routes and `meta-lister-admin assistant-config`
// (tasks ai-4-assistant-config-versions and ai-4b-assistant-config-routes). Served by the real cloud server
// (startCloudServer, so adminRoutes and its staff sign-in), not by a local router.
// No model, no G10, no real GHL: PGlite (or the TEST_DATABASE_URL Postgres) and loopback HTTP only.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createDealership, createStaffUser, createTenant, staffLogin } from '../src/cloud/services/tenancy.js';
import { createLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';

const execFileAsync = promisify(execFile);
const CLI = path.resolve('ops/tools/meta-lister-admin.mjs');

let t: TestCloud;
let server: CloudServer;
let tmpDir: string;
let platformToken: string;
let adminAToken: string;
let adminBToken: string;
let dealerB: string;

async function tokenFor(email: string, password: string): Promise<string> {
  const s = await staffLogin(t.cloud, email, password);
  if (!s) throw new Error(`test login failed for ${email}`);
  return s.token;
}

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: createLogger({ svc: 'test' }, () => {}) });
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'admin-a@dreidas.test', role: 'tenant_admin', password: 'tenant-pass-1' });
  const tenantB = await createTenant(t.cloud, 'Test Tenant B');
  dealerB = (await createDealership(t.cloud, tenantB['tenant_id'], 'Test Motors B'))['dealership_id'];
  await createStaffUser(t.cloud, { tenantId: tenantB['tenant_id'], email: 'admin-b@dreidas.test', role: 'tenant_admin', password: 'tenant-pass-2' });
  platformToken = await tokenFor('ops@dreidas.test', 'admin-pass-1'); // created by openTestCloud (test data)
  adminAToken = await tokenFor('admin-a@dreidas.test', 'tenant-pass-1');
  adminBToken = await tokenFor('admin-b@dreidas.test', 'tenant-pass-2');
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ai-config-cli-'));
});

afterAll(async () => {
  await server?.close();
  await t?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** Runs the CLI as its own process. Async on purpose: this process must keep serving meanwhile. */
async function cli(token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; json: any }> {
  const env: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url, META_LISTER_ADMIN_TOKEN: token };
  delete env['META_LISTER_ADMIN_PASSWORD'];
  let r: { code: number; stdout: string; stderr: string };
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, 'assistant-config', ...args], { env, timeout: 30_000 });
    r = { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    r = { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
  let json: unknown = null;
  try {
    json = r.stdout ? JSON.parse(r.stdout) : null;
  } catch {
    // not JSON
  }
  return { ...r, json };
}

function contentFile(name: string, content: unknown): string {
  const file = path.join(tmpDir, name);
  writeFileSync(file, JSON.stringify(content));
  return file;
}

async function api(token: string | null, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(server.url + p, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: await res.json() };
}

const GLOBAL = {
  instructions: 'Answer in two short sentences. Offer a visit.',
  settings: { provider: 'http', model: 'model-a', maxDraftChars: 600, timeoutMs: 10_000, credentialFile: 'reply-provider.token' },
  replays: [{ id: 'hours', conversation: [{ from: 'buyer', text: 'When are you open?' }], expect: { mustMention: ['open'] } }],
};

describe('meta-lister-admin assistant-config', () => {
  let g1: string;
  let g2: string;
  let o1: string;

  it('refuses a missing or unknown action, and a scope that is both or neither (exit 2, no call)', async () => {
    expect((await cli(platformToken, [])).code).toBe(2);
    expect((await cli(platformToken, ['publish'])).stderr).toContain('assistant-config needs one of');
    expect((await cli(platformToken, ['list'])).stderr).toContain('give --global or --dealership');
    expect((await cli(platformToken, ['list', '--global', '--dealership', t.dealershipId])).code).toBe(2);
    expect((await cli(platformToken, ['activate', '--id', 'acv_x'])).stderr).toContain('missing --note');
  });

  it('create-draft, list, activate and show the effective configuration', async () => {
    const d1 = await cli(platformToken, ['create-draft', '--global', '--file', contentFile('g1.json', GLOBAL)]);
    expect(d1.code, d1.stderr).toBe(0);
    expect(d1.json).toMatchObject({ scope: 'GLOBAL', version_number: 1, state: 'DRAFT', source: 'MANUAL' });
    g1 = d1.json.version_id;
    // The summary printed never carries the content.
    expect(d1.stdout).not.toContain('reply-provider.token');

    const a = await cli(platformToken, ['activate', '--id', g1, '--note', 'First testmarket instructions.']);
    expect(a.code, a.stderr).toBe(0);
    expect(a.json.state).toBe('ACTIVE');

    const list = await cli(adminAToken, ['list', '--global']);
    expect(list.json.map((v: { version_number: number; state: string }) => [v.version_number, v.state])).toEqual([[1, 'ACTIVE']]);

    const shown = await cli(adminAToken, ['show', '--id', g1]);
    expect(shown.json.content.instructions).toBe(GLOBAL.instructions);
    expect(shown.json.history).toMatchObject([{ action: 'ACTIVATE', review_note: 'First testmarket instructions.' }]);

    const eff = await cli(adminAToken, ['show', '--dealership', t.dealershipId, '--effective']);
    expect(eff.code, eff.stderr).toBe(0);
    expect(eff.json).toMatchObject({ dealershipId: t.dealershipId, global: { versionId: g1 }, override: null, instructions: GLOBAL.instructions });
  });

  it('a tenant admin cannot write the global configuration (403), but writes its own dealership override', async () => {
    const refused = await cli(adminAToken, ['create-draft', '--global', '--file', contentFile('g-bad.json', GLOBAL)]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('403 PLATFORM_ADMIN_ONLY');

    const d = await cli(adminAToken, ['create-draft', '--dealership', t.dealershipId, '--file', contentFile('o1.json', { instructions: 'We close at 5 on Saturdays.' })]);
    expect(d.code, d.stderr).toBe(0);
    o1 = d.json.version_id;
    expect((await cli(adminAToken, ['activate', '--id', o1, '--note', 'Saturday hours.'])).code).toBe(0);
    const eff = await cli(adminAToken, ['show', '--dealership', t.dealershipId, '--effective']);
    expect(eff.json.override.versionId).toBe(o1);
    expect(eff.json.instructions).toBe(`${GLOBAL.instructions}\n\nWe close at 5 on Saturdays.`);
  });

  it('diff and rollback', async () => {
    const d2 = await cli(platformToken, [
      'create-draft', '--global', '--based-on', g1,
      '--file', contentFile('g2.json', { ...GLOBAL, settings: { ...GLOBAL.settings, model: 'model-b' } }),
    ]);
    g2 = d2.json.version_id;
    const diff = await cli(platformToken, ['diff', '--id', g1, '--to', g2]);
    expect(diff.json).toMatchObject({ same: false, instructions: [], settings: [{ key: 'model', from: 'model-a', to: 'model-b' }] });
    expect((await cli(platformToken, ['activate', '--id', g2, '--note', 'Try model b.'])).code).toBe(0);
    // A rollback names the version it replaces (--current): exit 2 without it, nothing sent.
    expect((await cli(platformToken, ['rollback', '--global', '--note', 'Back to model a.'])).stderr).toContain('missing --current');
    const rollback = ['rollback', '--global', '--current', g2, '--note', 'Back to model a.', '--approver', 'Trainer D'];
    const back = await cli(platformToken, rollback);
    expect(back.code, back.stderr).toBe(0);
    expect(back.json).toMatchObject({ version_id: g1, state: 'ACTIVE' });
    // The same command again (its answer lost, say) is refused: g2 is no longer the active version.
    const retried = await cli(platformToken, rollback);
    expect(retried.code).toBe(1);
    expect(retried.stderr).toContain('409 ACTIVE_VERSION_CHANGED');
    expect((await cli(platformToken, ['list', '--global'])).json.find((v: { state: string }) => v.state === 'ACTIVE').version_id).toBe(g1);
    const again = await cli(platformToken, ['rollback', '--global', '--current', g1, '--note', 'Again.']);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('409 NOTHING_TO_ROLL_BACK');
  });

  it('a training export needs --source-ref, and its activation needs --approver', async () => {
    expect((await cli(platformToken, ['create-draft', '--global', '--from-training', '--file', contentFile('tr.json', GLOBAL)])).stderr).toContain('missing --source-ref');
    const d = await cli(platformToken, ['create-draft', '--global', '--from-training', '--source-ref', 'export-2026-11-18', '--file', contentFile('tr.json', GLOBAL)]);
    expect(d.json).toMatchObject({ source: 'TRAINING_IMPORT', state: 'DRAFT' });
    const refused = await cli(platformToken, ['activate', '--id', d.json.version_id, '--note', 'Reviewed.']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('409 APPROVAL_REQUIRED');
    const ok = await cli(platformToken, ['activate', '--id', d.json.version_id, '--note', 'Reviewed with Trainer D.', '--approver', 'Trainer D']);
    expect(ok.json.state).toBe('ACTIVE');
  });

  it('refuses a file that is not JSON, and content with a secret-like key (400)', async () => {
    const notJson = path.join(tmpDir, 'bad.json');
    writeFileSync(notJson, 'instructions: hi');
    expect((await cli(platformToken, ['create-draft', '--global', '--file', notJson])).stderr).toContain('is not JSON');
    const secret = await cli(platformToken, ['create-draft', '--global', '--file', contentFile('s.json', { ...GLOBAL, settings: { ...GLOBAL.settings, apiKey: 'x' } })]);
    expect(secret.code).toBe(1);
    expect(secret.stderr).toContain('400 INVALID_INPUT');
  });
});

describe('the admin routes', () => {
  it('need a staff token', async () => {
    expect((await api(null, 'GET', '/v1/admin/assistant-config/versions')).status).toBe(401);
  });

  it('answer 404 to another tenant for every read and write of a dealership override', async () => {
    const override = (await api(adminAToken, 'GET', `/v1/admin/assistant-config/versions?dealership_id=${t.dealershipId}`)).json.versions[0];
    const id = override.version_id as string;
    const calls: [string, string, unknown?][] = [
      ['GET', `/v1/admin/assistant-config/versions?dealership_id=${t.dealershipId}`],
      ['GET', `/v1/admin/assistant-config/versions/${id}`],
      ['GET', `/v1/admin/assistant-config/versions/${id}/diff?to=${id}`],
      ['POST', '/v1/admin/assistant-config/versions', { dealership_id: t.dealershipId, content: { instructions: 'x' } }],
      ['POST', `/v1/admin/assistant-config/versions/${id}/activate`, { review_note: 'x' }],
      ['POST', '/v1/admin/assistant-config/rollback', { dealership_id: t.dealershipId, expected_active_version_id: id, review_note: 'x' }],
      ['GET', `/v1/admin/assistant-config/dealerships/${t.dealershipId}/effective`],
    ];
    for (const [method, p, body] of calls) {
      const r = await api(adminBToken, method, p, body);
      expect(r.status, `${method} ${p}`).toBe(404);
    }
    // Its own dealership: the global configuration only.
    const own = await api(adminBToken, 'GET', `/v1/admin/assistant-config/dealerships/${dealerB}/effective`);
    expect(own.status).toBe(200);
    expect(own.json.override).toBeNull();
  });

  it('a manual draft based on an unapproved training draft is labelled TRAINING_IMPORT and needs approved_by (409 without)', async () => {
    const base = '/v1/admin/assistant-config/versions';
    const tr = await api(adminAToken, 'POST', base, {
      dealership_id: t.dealershipId, source: 'TRAINING_IMPORT', source_ref: 'export-2026-11-19-api', content: { instructions: 'Imported via API.' },
    });
    expect(tr.status).toBe(201);
    const edit = await api(adminAToken, 'POST', base, {
      dealership_id: t.dealershipId, based_on_version_id: tr.json.version_id, content: { instructions: 'Imported via API, edited.' },
    });
    expect(edit).toMatchObject({ status: 201, json: { source: 'TRAINING_IMPORT', source_ref: 'export-2026-11-19-api', state: 'DRAFT' } });
    const refused = await api(adminAToken, 'POST', `${base}/${edit.json.version_id}/activate`, { review_note: 'Small edit.' });
    expect(refused).toMatchObject({ status: 409, json: { error: 'APPROVAL_REQUIRED' } });
    const ok = await api(adminAToken, 'POST', `${base}/${edit.json.version_id}/activate`, { review_note: 'Reviewed with Trainer D.', approved_by: 'Trainer D' });
    expect(ok).toMatchObject({ status: 200, json: { state: 'ACTIVE', approved_by: 'Trainer D' } });
  });

  it('audit every change through the routes, never with instructions, examples or settings values', async () => {
    const rows = await t.cloud.db.query<{ action: string; data: unknown }>("SELECT action, data FROM audit_events WHERE action LIKE 'ASSISTANT_CONFIG_%'");
    expect(new Set(rows.map((r) => r.action))).toEqual(new Set(['ASSISTANT_CONFIG_DRAFT_CREATED', 'ASSISTANT_CONFIG_ACTIVATED', 'ASSISTANT_CONFIG_ROLLED_BACK']));
    const text = JSON.stringify(rows);
    for (const secret of [GLOBAL.instructions, 'reply-provider.token', 'model-b', 'We close at 5', 'Imported via API']) expect(text).not.toContain(secret);
  });

  it('refuse unknown body fields, and a rollback that does not name the version it replaces', async () => {
    const r = await api(platformToken, 'POST', '/v1/admin/assistant-config/rollback', { review_note: 'x', expected_active_version_id: 'acv_x', force: true });
    expect(r).toMatchObject({ status: 400, json: { error: 'INVALID_INPUT' } });
    const unnamed = await api(platformToken, 'POST', '/v1/admin/assistant-config/rollback', { review_note: 'x' });
    expect(unnamed).toMatchObject({ status: 400, json: { error: 'INVALID_INPUT' } });
  });
});
