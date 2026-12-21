// SIMULATED, testmarket only: scripts/ai-import-training-export.mjs (task ai-6-training-import). A reviewed training
// export becomes a DRAFT assistant configuration version (ai-4) and never an active one. The export here is a
// synthetic fixture (test/fixtures/ai-import/); no real training data is in the repo, and Trainer D's training database is
// never read. The admin routes are served from a local router, as in test/cloud.ai-config-api.test.ts. No model, no
// G10, no real GHL: PGlite (or the TEST_DATABASE_URL Postgres) and loopback HTTP only.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activateConfigVersion,
  assistantConfigRoutes,
  createConfigDraft,
  getConfigVersion,
  listConfigVersions,
  resolveAssistantConfig,
  type ConfigContent,
} from '../src/cloud/assistant/config/index.js';
import { authenticateStaff, createStaffUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { parseOr400 } from '../src/cloud/services/util.js';
import { bearerToken, HttpError, readJson, Router, sendJson, startHttpServer, type RouteContext, type StartedServer } from '../src/shared/http.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve('scripts/ai-import-training-export.mjs');
const FIXTURE = path.resolve('test/fixtures/ai-import/synthetic-training-export.json');
const fixtureText = readFileSync(FIXTURE, 'utf8');
const fixtureSha = createHash('sha256').update(readFileSync(FIXTURE)).digest('hex');

let t: TestCloud;
let server: StartedServer;
let tmpDir: string;
let platformToken: string;
let adminAToken: string;
let activeGlobalId: string;
let fileCounter = 0;

const BASE_INSTRUCTIONS = 'SYNTHETIC Dreidas base rules: be honest, never promise a price, offer a visit.';
const baseContent: ConfigContent = {
  instructions: BASE_INSTRUCTIONS,
  settings: { provider: 'http', model: 'model-a', maxDraftChars: 800, timeoutMs: 15_000, credentialFile: 'reply-provider.token' },
  exampleSets: [
    {
      name: 'starter',
      examples: [{ id: 'a-1', intent: 'vehicle_availability', conversation: [{ from: 'buyer', text: 'Still there?' }], reply: 'Yes. Want to see it?' }],
    },
  ],
  replays: [{ id: 'replay-1', conversation: [{ from: 'buyer', text: 'Available?' }], expect: { mustMention: ['available'] } }],
};

beforeAll(async () => {
  t = await openTestCloud();
  const router = new Router();
  assistantConfigRoutes(router, t.cloud, {
    staffOnly: (handler) => async (ctx: RouteContext) => {
      const token = bearerToken(ctx.req);
      const staff = token ? await authenticateStaff(t.cloud, token) : null;
      if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
      await handler(ctx, staff);
    },
    body: async <S extends z.ZodTypeAny>(ctx: RouteContext, schema: S, limit?: number) => parseOr400(schema, await readJson(ctx.req, limit)),
  });
  server = await startHttpServer(async (req, res) => {
    try {
      if (!(await router.dispatch(req, res))) throw new HttpError(404, 'NOT_FOUND');
    } catch (err) {
      if (err instanceof HttpError) sendJson(res, err.status, { error: err.code, message: err.message });
      else sendJson(res, 500, { error: 'INTERNAL' });
    }
  });
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'admin-a@dreidas.test', role: 'tenant_admin', password: 'tenant-pass-1' });
  platformToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token; // test data from openTestCloud
  adminAToken = (await staffLogin(t.cloud, 'admin-a@dreidas.test', 'tenant-pass-1'))!.token;
  const draft = await createConfigDraft(t.cloud, t.admin, { content: baseContent });
  activeGlobalId = (await activateConfigVersion(t.cloud, t.admin, draft.version_id, { reviewNote: 'synthetic base for the import test' })).version_id;
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ai-import-'));
});

afterAll(async () => {
  await server?.close();
  await t?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** Runs the import script as its own process. Async on purpose: this process must keep serving meanwhile. */
async function run(args: string[], token: string | null = platformToken): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url };
  delete env['META_LISTER_ADMIN_TOKEN'];
  if (token) env['META_LISTER_ADMIN_TOKEN'] = token;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], { env, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const jsonOut = (r: { stdout: string }) => JSON.parse(r.stdout);

/** A variant of the synthetic export, written to a fresh file. */
function variant(change: (data: any) => void): string {
  const data = JSON.parse(fixtureText);
  change(data);
  const file = path.join(tmpDir, `variant-${++fileCounter}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  return file;
}

const globalVersions = () => listConfigVersions(t.cloud, t.admin, { dealershipId: null });

describe('validation (no cloud contact)', () => {
  it('--check accepts the synthetic export and reports its counts and sha256 without any token', async () => {
    const r = await run(['--file', FIXTURE, '--check', '--json'], null);
    expect(r.code, r.stderr).toBe(0);
    const out = jsonOut(r);
    expect(out).toMatchObject({
      ok: true,
      file_sha256: fixtureSha,
      exported_at: '2026-11-19T10:00:00.000Z',
      counts: { categories: 4, categories_with_instructions: 3, examples: 4, example_sets: 3, reference_documents_not_imported: 1 },
    });
  });

  const refusals: [string, (d: any) => void, RegExp][] = [
    ['a wrong format', (d) => (d.format = 'something-else'), /format/],
    ['a wrong version', (d) => (d.version = 2), /version/],
    ['a changed status line', (d) => (d.status = 'APPROVED PRODUCTION POLICY'), /status/],
    ['a bad export date', (d) => (d.exportedAt = 'yesterday'), /exportedAt/],
    ['an unknown top-level field', (d) => (d.apiKey = 'x'), /apiKey/],
    ['an unknown category field', (d) => (d.categories[1].systemPrompt = 'x'), /systemPrompt/],
    ['an unknown example field', (d) => (d.categories[1].examples[0].context = []), /context/],
    ['an unknown example kind', (d) => (d.categories[1].examples[0].kind = 'disliked'), /kind/],
    ['an oversize reply', (d) => (d.categories[1].examples[0].reply = 'x'.repeat(2_001)), /reply.*2000/],
    ['an oversize buyer message', (d) => (d.categories[1].examples[0].buyer = 'x'.repeat(2_001)), /buyer.*2000/],
    ['oversize instructions', (d) => (d.categories[1].instructions = 'x'.repeat(20_001)), /instructions/],
    ['too many examples in one category', (d) => (d.categories[1].examples = Array.from({ length: 201 }, (_, i) => ({ buyer: `b${i}`, reply: `r${i}`, kind: 'approved', note: '' }))), /examples/],
    ['a repeated category id', (d) => (d.categories[2].id = d.categories[1].id), /repeat/],
    ['a bad category id', (d) => (d.categories[1].id = '../etc'), /id/],
    ['no categories', (d) => (d.categories = []), /categories/],
  ];
  for (const [what, change, message] of refusals) {
    it(`refuses ${what} and creates nothing`, async () => {
      const before = (await globalVersions()).length;
      const r = await run(['--file', variant(change), '--global']);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(message);
      expect(r.stderr).toMatch(/refused/i);
      expect((await globalVersions()).length).toBe(before);
    });
  }

  it('refuses a file that is not JSON, an oversize file and a missing file', async () => {
    const notJson = path.join(tmpDir, 'not-json.json');
    writeFileSync(notJson, '{ not json');
    const big = path.join(tmpDir, 'big.json');
    writeFileSync(big, ' '.repeat(2 * 1024 * 1024 + 1));
    for (const [file, message] of [[notJson, /not JSON/], [big, /larger than/], [path.join(tmpDir, 'missing.json'), /cannot read/]] as const) {
      const r = await run(['--file', file, '--check']);
      expect(r.code, file).toBe(2);
      expect(r.stderr).toMatch(message);
    }
  });

  it('needs --global or --dealership, and a file', async () => {
    expect((await run(['--file', FIXTURE])).code).toBe(2);
    expect((await run(['--file', FIXTURE, '--global', '--dealership', t.dealershipId])).code).toBe(2);
    expect((await run(['--global'])).code).toBe(2);
  });
});

describe('import into a DRAFT', () => {
  let draftId: string;

  it('a valid export becomes a DRAFT with the right counts, source and sha, and prints the review diff', async () => {
    const r = await run(['--file', FIXTURE, '--global']);
    expect(r.code, r.stderr).toBe(0);
    const versions = await globalVersions();
    const drafts = versions.filter((v) => v.state === 'DRAFT');
    expect(drafts).toHaveLength(1);
    const draft = await getConfigVersion(t.cloud, t.admin, drafts[0]!.version_id);
    draftId = draft.version_id;
    expect(draft).toMatchObject({ state: 'DRAFT', source: 'TRAINING_IMPORT', based_on_version_id: activeGlobalId, approved_by: null });
    expect(draft.source_ref).toBe(`training-export sha256=${fixtureSha} exported=2026-11-19T10:00:00.000Z`);
    // The base rules stay; the training block holds every category that has instructions, in export order.
    expect(draft.content.instructions.startsWith(BASE_INSTRUCTIONS)).toBe(true);
    expect(draft.content.instructions).toContain('## Vehicle Availability');
    expect(draft.content.instructions).toContain('SYNTHETIC: never promise a price in chat; invite the buyer in.');
    expect(draft.content.instructions).not.toContain('## Synthetic Custom Topic'); // no instructions: no heading
    // Settings and replays come unchanged from the active version; the starter set stays, three training sets are added.
    expect(draft.content.settings).toEqual(baseContent.settings);
    expect(draft.content.replays).toEqual(baseContent.replays);
    const sets = Object.fromEntries(draft.content.exampleSets.map((s) => [s.name, s.examples]));
    expect(Object.keys(sets).sort()).toEqual(['starter', 'training-price-objections', 'training-synthetic-custom-topic', 'training-vehicle-availability']);
    expect(sets['training-vehicle-availability']).toHaveLength(2);
    expect(sets['training-vehicle-availability']![0]).toEqual({
      id: 'ex-1',
      intent: 'vehicle_availability',
      conversation: [{ from: 'buyer', text: 'SYNTHETIC: is the test sedan still available?' }],
      reply: 'SYNTHETIC: yes, it is on the lot today. When would you like to see it?',
    });
    expect(sets['training-price-objections']![0]!.intent).toBe('price_objection');
    expect(sets['training-synthetic-custom-topic']![0]!.intent).toBe('general');
    // The review output: the sha, the diff against the ACTIVE version, and that nothing was activated.
    expect(r.stdout).toContain(fixtureSha);
    expect(r.stdout).toContain(draftId);
    expect(r.stdout).toContain(`against the ACTIVE version ${activeGlobalId}`);
    expect(r.stdout).toMatch(/\+ ## Vehicle Availability/);
    expect(r.stdout).toMatch(/added: .*training-vehicle-availability/);
    expect(r.stdout).toMatch(/NOT active/);
    expect(r.stdout).toMatch(/reference document titles are not imported/i);
  });

  it('nothing activates: the active version, the resolver and the event log are unchanged', async () => {
    const active = (await globalVersions()).filter((v) => v.state === 'ACTIVE');
    expect(active.map((v) => v.version_id)).toEqual([activeGlobalId]);
    const resolved = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(resolved.ok && resolved.config.global.versionId).toBe(activeGlobalId);
    const events = await t.cloud.db.query('SELECT action, version_id FROM assistant_config_events');
    expect(events).toEqual([{ action: 'ACTIVATE', version_id: activeGlobalId }]);
    // The script has no way to activate or roll back at all.
    const src = readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/\/activate|\/rollback/);
    expect(src).not.toMatch(/from\s+['"][^'"]*src\//);
  });

  it('a second import of the same file is detected and creates nothing', async () => {
    const before = (await globalVersions()).length;
    const r = await run(['--file', FIXTURE, '--global']);
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/already imported/);
    expect(r.stderr).toContain(draftId);
    expect((await globalVersions()).length).toBe(before);
    // A copy with the same bytes under another name is the same export.
    const copy = path.join(tmpDir, 'copy-of-export.json');
    writeFileSync(copy, readFileSync(FIXTURE));
    expect((await run(['--file', copy, '--global'])).code).toBe(3);
  });

  it('after Trainer D approves, the next export replaces the training block and the training sets instead of adding to them', async () => {
    await activateConfigVersion(t.cloud, t.admin, draftId, { reviewNote: 'synthetic: Trainer D reviewed the diff', approvedBy: 'Trainer D (synthetic)' });
    const next = variant((d) => {
      d.exportedAt = '2026-11-20T09:00:00.000Z';
      d.categories[1].instructions = 'SYNTHETIC: a newer availability rule.';
      d.categories[2].examples = [];
    });
    const r = await run(['--file', next, '--global', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const out = jsonOut(r);
    expect(out).toMatchObject({ ok: true, state: 'DRAFT', based_on_version_id: draftId });
    const draft = await getConfigVersion(t.cloud, t.admin, out.version_id);
    expect(draft.content.instructions.match(/## Vehicle Availability/g)).toHaveLength(1);
    expect(draft.content.instructions).toContain('SYNTHETIC: a newer availability rule.');
    expect(draft.content.instructions).not.toContain('Offer a time to come see it.');
    expect(draft.content.instructions.startsWith(BASE_INSTRUCTIONS)).toBe(true);
    expect(draft.content.exampleSets.map((s) => s.name).sort()).toEqual(['starter', 'training-synthetic-custom-topic', 'training-vehicle-availability']);
    expect(out.diff.exampleSets.removed).toEqual(['training-price-objections']);
    // Still nothing activated by the script: the approved import stays the active one.
    expect((await globalVersions()).filter((v) => v.state === 'ACTIVE').map((v) => v.version_id)).toEqual([draftId]);
  });

  it('into a dealership with no override yet: a DRAFT override with the training content only', async () => {
    const r = await run(['--file', FIXTURE, '--dealership', t.dealershipId, '--json'], adminAToken);
    expect(r.code, r.stderr).toBe(0);
    const draft = await getConfigVersion(t.cloud, t.admin, jsonOut(r).version_id);
    expect(draft).toMatchObject({ scope: 'DEALERSHIP', dealership_id: t.dealershipId, state: 'DRAFT', source: 'TRAINING_IMPORT', based_on_version_id: null });
    expect(draft.content.settings).toEqual({});
    expect(draft.content.exampleSets).toHaveLength(3);
    expect(draft.content.instructions).toMatch(/^=== Training instructions/);
  });

  it('the cloud still decides who may write: a tenant admin cannot import into the global configuration', async () => {
    const other = variant((d) => (d.exportedAt = '2026-11-21T09:00:00.000Z'));
    const r = await run(['--file', other, '--global'], adminAToken);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/403/);
  });
});
