// SIMULATED, testmarket only: the versioned assistant configuration store (task ai-4-assistant-config-versions).
// Global sales instructions, per-dealership overrides, model/provider settings, approved example sets and replay
// definitions, with DRAFT, ACTIVE and RETIRED versions, audited activation and rollback, and the resolver. No model,
// no G10, no real GHL: only PGlite (or the TEST_DATABASE_URL Postgres).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activateConfigVersion,
  CONFIG_LIMITS,
  CONFIG_INTENTS,
  createConfigDraft,
  diffConfigVersions,
  effectiveConfigForStaff,
  getConfigVersion,
  listConfigVersions,
  resolveAssistantConfig,
  rollbackConfig,
  type ConfigContent,
} from '../src/cloud/assistant/config/index.js';
import { REPLY_INTENTS, REPLY_LIMITS } from '../src/cloud/assistant/reply-provider.js';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { HttpError } from '../src/shared/http.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';

let t: TestCloud;
let platform: StaffPrincipal;
let adminA: StaffPrincipal;
let operatorA: StaffPrincipal;
let adminB: StaffPrincipal;
let dealerA2: string;
let dealerB: string;

const globalContent = (instructions: string, model = 'model-a'): ConfigContent => ({
  instructions,
  settings: { provider: 'http', model, maxDraftChars: 800, timeoutMs: 15_000, temperature: 0.3, credentialFile: 'reply-provider.token' },
  exampleSets: [
    {
      name: 'starter',
      examples: [
        {
          id: 'avail-1',
          intent: 'vehicle_availability',
          conversation: [{ from: 'buyer', text: 'Is the 2021 Camry still available?' }],
          reply: 'Yes, it is still here. Would you like to come see it today or tomorrow?',
        },
      ],
    },
  ],
  replays: [
    {
      id: 'replay-avail',
      intent: 'vehicle_availability',
      conversation: [{ from: 'buyer', text: 'Still available?' }],
      expect: { mustMention: ['available'], mustNotMention: ['guarantee'], maxChars: 400 },
    },
  ],
});

async function refusal(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

async function auditRows(action?: string) {
  return t.cloud.db.query<{ action: string; actor_id: string; tenant_id: string | null; target: string; data: Record<string, unknown> }>(
    `SELECT action, actor_id, tenant_id, target, data FROM audit_events WHERE action LIKE 'ASSISTANT_CONFIG_%' ${action ? 'AND action = $1' : ''} ORDER BY at, audit_id`,
    action ? [action] : [],
  );
}

beforeAll(async () => {
  t = await openTestCloud();
  platform = t.admin;
  const a = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'admin-a@dreidas.test', role: 'tenant_admin', password: 'tenant-pass-1' }));
  adminA = a;
  operatorA = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'op-a@dreidas.test', role: 'operator', password: 'operator-pass-1' }));
  dealerA2 = (await createDealership(t.cloud, t.tenantId, 'Test Motors A2'))['dealership_id'];
  const tenantB = await createTenant(t.cloud, 'Test Tenant B');
  dealerB = (await createDealership(t.cloud, tenantB['tenant_id'], 'Test Motors B'))['dealership_id'];
  adminB = principalForUser(await createStaffUser(t.cloud, { tenantId: tenantB['tenant_id'], email: 'admin-b@dreidas.test', role: 'tenant_admin', password: 'tenant-pass-2' }));
});

afterAll(async () => {
  await t?.close();
});

describe('limits and intents', () => {
  it('match the reply provider contract (copied, because production code must not import that module yet)', () => {
    expect([...CONFIG_INTENTS]).toEqual([...REPLY_INTENTS]);
    expect(CONFIG_LIMITS.maxDraftChars).toBe(REPLY_LIMITS.maxDraftChars);
    expect(CONFIG_LIMITS.maxTimeoutMs).toBe(REPLY_LIMITS.maxTimeoutMs);
    expect(CONFIG_LIMITS.maxMessageChars).toBe(REPLY_LIMITS.maxMessageChars);
    expect(CONFIG_LIMITS.maxMessages).toBe(REPLY_LIMITS.maxMessages);
  });
});

describe('before any version is active', () => {
  it('the resolver answers NOT_CONFIGURED, and a rollback has nothing to go back to', async () => {
    expect(await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId })).toEqual({ ok: false, code: 'NOT_CONFIGURED' });
    expect((await refusal(() => rollbackConfig(t.cloud, platform, { dealershipId: null, expectedActiveVersionId: 'acv_none', reviewNote: 'test' }))).code).toBe('NOTHING_TO_ROLL_BACK');
  });
});

describe('drafts, activation and rollback', () => {
  let g1: string;
  let g2: string;
  let sha1: string;

  it('creates a global draft, numbered 1, content hashed, audited without secrets', async () => {
    const v = await createConfigDraft(t.cloud, platform, { dealershipId: null, content: globalContent('Be friendly and short. Offer a visit.') });
    g1 = v.version_id;
    expect(v).toMatchObject({ scope: 'GLOBAL', tenant_id: null, dealership_id: null, version_number: 1, state: 'DRAFT', source: 'MANUAL' });
    expect(v.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    const [row] = await auditRows('ASSISTANT_CONFIG_DRAFT_CREATED');
    expect(row).toMatchObject({ actor_id: platform.userId, tenant_id: null, target: g1 });
    expect(row!.data).toMatchObject({ scope: 'GLOBAL', version_number: 1, source: 'MANUAL', content_sha256: v.content_sha256 });
    // The audit row names neither the instructions nor the settings.
    expect(JSON.stringify(row!.data)).not.toContain('Be friendly');
    expect(JSON.stringify(row!.data)).not.toContain('reply-provider.token');
  });

  it('only a platform admin writes the global configuration', async () => {
    expect((await refusal(() => createConfigDraft(t.cloud, adminA, { dealershipId: null, content: globalContent('x') }))).status).toBe(403);
    expect((await refusal(() => activateConfigVersion(t.cloud, adminA, g1, { reviewNote: 'ok' }))).status).toBe(403);
  });

  it('activation needs a review note; then the resolver returns the global configuration', async () => {
    expect((await refusal(() => activateConfigVersion(t.cloud, platform, g1, { reviewNote: '  ' }))).code).toBe('REVIEW_NOTE_REQUIRED');
    const v = await activateConfigVersion(t.cloud, platform, g1, { reviewNote: 'Starter instructions for the testmarket pilot.' });
    expect(v.state).toBe('ACTIVE');
    const r = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.global.versionId).toBe(g1);
    expect(r.config.override).toBeNull();
    expect(r.config.instructions).toBe('Be friendly and short. Offer a visit.');
    expect(r.config.settings.model).toBe('model-a');
    sha1 = r.config.contentSha256;
  });

  it('a second global activation retires the first: exactly one ACTIVE global', async () => {
    g2 = (await createConfigDraft(t.cloud, platform, { dealershipId: null, basedOnVersionId: g1, content: globalContent('Be friendly. Always offer two visit times.', 'model-b') })).version_id;
    await activateConfigVersion(t.cloud, platform, g2, { reviewNote: 'Two visit times.' });
    const rows = await t.cloud.db.query("SELECT version_id, state FROM assistant_config_versions WHERE scope = 'GLOBAL' ORDER BY version_number");
    expect(rows).toEqual([
      { version_id: g1, state: 'RETIRED' },
      { version_id: g2, state: 'ACTIVE' },
    ]);
    const r = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(r.ok && r.config.settings.model).toBe('model-b');
    expect(r.ok && r.config.contentSha256).not.toBe(sha1);
  });

  it('the database itself refuses a second ACTIVE row in one scope', async () => {
    await expect(t.cloud.db.query("UPDATE assistant_config_versions SET state = 'ACTIVE' WHERE version_id = $1", [g1])).rejects.toThrow();
  });

  it('rollback restores the previous version exactly, audited with who and the note', async () => {
    const before = await getConfigVersion(t.cloud, platform, g1);
    const back = await rollbackConfig(t.cloud, platform, { dealershipId: null, expectedActiveVersionId: g2, reviewNote: 'Model b drafts too long.', approvedBy: 'Trainer D' });
    expect(back).toMatchObject({ version_id: g1, state: 'ACTIVE' });
    expect(back.content).toEqual(before.content);
    expect(back.content_sha256).toBe(before.content_sha256);
    const r = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(r.ok && r.config.contentSha256).toBe(sha1);
    expect(r.ok && r.config.instructions).toBe('Be friendly and short. Offer a visit.');
    expect((await getConfigVersion(t.cloud, platform, g2)).state).toBe('RETIRED');
    const [row] = await auditRows('ASSISTANT_CONFIG_ROLLED_BACK');
    expect(row).toMatchObject({ actor_id: platform.userId, target: g1 });
    expect(row!.data).toMatchObject({ scope: 'GLOBAL', version_id: g1, replaced_version_id: g2, review_note: 'Model b drafts too long.', approved_by: 'Trainer D' });
    // The same request again (a lost answer, retried) names g2, which is no longer active: refused, nothing moves.
    const retry = await refusal(() => rollbackConfig(t.cloud, platform, { dealershipId: null, expectedActiveVersionId: g2, reviewNote: 'Model b drafts too long.' }));
    expect([retry.status, retry.code]).toEqual([409, 'ACTIVE_VERSION_CHANGED']);
    expect((await auditRows('ASSISTANT_CONFIG_ROLLED_BACK')).length).toBe(1);
    // g1 had no predecessor: the only global is never rolled away.
    expect((await refusal(() => rollbackConfig(t.cloud, platform, { dealershipId: null, expectedActiveVersionId: g1, reviewNote: 'again' }))).code).toBe('NOTHING_TO_ROLL_BACK');
  });

  it('a version is immutable: show, list and history agree', async () => {
    const shown = await getConfigVersion(t.cloud, platform, g2);
    expect(shown.content.instructions).toBe('Be friendly. Always offer two visit times.');
    expect(shown.history.map((h) => h.action)).toEqual(['ACTIVATE', 'ROLLBACK']);
    const list = await listConfigVersions(t.cloud, operatorA, { dealershipId: null });
    expect(list.map((v) => [v.version_number, v.state])).toEqual([
      [2, 'RETIRED'],
      [1, 'ACTIVE'],
    ]);
  });

  it('diff names what changed', async () => {
    const d = await diffConfigVersions(t.cloud, platform, g1, g2);
    expect(d.same).toBe(false);
    expect(d.instructions).toEqual([
      { op: '-', line: 'Be friendly and short. Offer a visit.' },
      { op: '+', line: 'Be friendly. Always offer two visit times.' },
    ]);
    expect(d.settings).toEqual([{ key: 'model', from: 'model-a', to: 'model-b' }]);
    expect(d.exampleSets).toEqual({ added: [], removed: [], changed: [] });
    expect((await diffConfigVersions(t.cloud, platform, g1, g1)).same).toBe(true);
  });
});

describe('per-dealership overrides', () => {
  let o1: string;
  let o2: string;

  it('a tenant admin creates and activates an override that applies only to its dealership', async () => {
    o1 = (
      await createConfigDraft(t.cloud, adminA, {
        dealershipId: t.dealershipId,
        content: { instructions: 'Our showroom opens at 9 on Saturdays.', settings: { maxDraftChars: 500 }, exampleSets: [], replays: [] },
      })
    ).version_id;
    const v = await activateConfigVersion(t.cloud, adminA, o1, { reviewNote: 'Saturday hours.' });
    expect(v).toMatchObject({ scope: 'DEALERSHIP', tenant_id: t.tenantId, dealership_id: t.dealershipId, state: 'ACTIVE', version_number: 1 });

    const mine = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(mine.ok).toBe(true);
    if (!mine.ok) return;
    expect(mine.config.override?.versionId).toBe(o1);
    expect(mine.config.instructions).toBe('Be friendly and short. Offer a visit.\n\nOur showroom opens at 9 on Saturdays.');
    expect(mine.config.settings).toMatchObject({ model: 'model-a', maxDraftChars: 500 });

    for (const other of [
      { tenantId: t.tenantId, dealershipId: dealerA2 },
      { tenantId: (await t.cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealerB]))!['tenant_id'], dealershipId: dealerB },
    ]) {
      const r = await resolveAssistantConfig(t.cloud.db, other);
      expect(r.ok && r.config.override).toBeNull();
      expect(r.ok && r.config.instructions).toBe('Be friendly and short. Offer a visit.');
      expect(r.ok && r.config.settings.maxDraftChars).toBe(800);
    }
  });

  it('the resolver refuses a dealership outside the given tenant', async () => {
    expect(await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: dealerB })).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('at most one ACTIVE override per dealership, and its rollback falls back to the global configuration', async () => {
    o2 = (await createConfigDraft(t.cloud, adminA, { dealershipId: t.dealershipId, content: { instructions: 'Open 8 to 6 on Saturdays.' } })).version_id;
    await activateConfigVersion(t.cloud, adminA, o2, { reviewNote: 'New hours.' });
    const active = await t.cloud.db.query("SELECT version_id FROM assistant_config_versions WHERE scope_key = $1 AND state = 'ACTIVE'", [t.dealershipId]);
    expect(active).toEqual([{ version_id: o2 }]);
    const back = await rollbackConfig(t.cloud, adminA, { dealershipId: t.dealershipId, expectedActiveVersionId: o2, reviewNote: 'Wrong hours.' });
    expect(back.version_id).toBe(o1);
    let r = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(r.ok && r.config.override?.versionId).toBe(o1);
    // o1 had no predecessor: rolling it back leaves the dealership on the global configuration alone.
    const none = await rollbackConfig(t.cloud, adminA, { dealershipId: t.dealershipId, expectedActiveVersionId: o1, reviewNote: 'No override for now.' });
    expect(none).toMatchObject({ version_id: o1, state: 'RETIRED' });
    r = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(r.ok && r.config.override).toBeNull();
    // A retired version may be activated again (roll forward), with a note.
    await activateConfigVersion(t.cloud, adminA, o2, { reviewNote: 'Hours confirmed after all.' });
    r = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    expect(r.ok && r.config.override?.versionId).toBe(o2);
  });

  it('an operator may read but not change the configuration', async () => {
    expect((await listConfigVersions(t.cloud, operatorA, { dealershipId: t.dealershipId })).length).toBe(2);
    expect((await refusal(() => createConfigDraft(t.cloud, operatorA, { dealershipId: t.dealershipId, content: { instructions: 'x' } }))).status).toBe(403);
    expect((await refusal(() => activateConfigVersion(t.cloud, operatorA, o1, { reviewNote: 'x' }))).status).toBe(403);
  });

  it('another tenant gets 404 for every read and write', async () => {
    const calls: (() => Promise<unknown>)[] = [
      () => getConfigVersion(t.cloud, adminB, o1),
      () => listConfigVersions(t.cloud, adminB, { dealershipId: t.dealershipId }),
      () => createConfigDraft(t.cloud, adminB, { dealershipId: t.dealershipId, content: { instructions: 'x' } }),
      () => activateConfigVersion(t.cloud, adminB, o1, { reviewNote: 'x' }),
      () => rollbackConfig(t.cloud, adminB, { dealershipId: t.dealershipId, expectedActiveVersionId: o2, reviewNote: 'x' }),
      () => diffConfigVersions(t.cloud, adminB, o1, o2),
      () => effectiveConfigForStaff(t.cloud, adminB, t.dealershipId),
    ];
    for (const call of calls) expect((await refusal(call)).status).toBe(404);
    // Its own dealership works and sees the global configuration only.
    const own = await effectiveConfigForStaff(t.cloud, adminB, dealerB);
    expect(own.ok && own.config.override).toBeNull();
  });

  it('a rollback names the version it replaces, so a retried request never goes back a second step', async () => {
    const dealer = (await createDealership(t.cloud, t.tenantId, 'Test Motors A3'))['dealership_id'];
    const ids: string[] = [];
    for (const text of ['Hours v1.', 'Hours v2.', 'Hours v3.']) {
      const v = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, content: { instructions: text } });
      await activateConfigVersion(t.cloud, adminA, v.version_id, { reviewNote: text });
      ids.push(v.version_id);
    }
    const [v1, v2, v3] = ids as [string, string, string];
    const activeNow = () => t.cloud.db.query("SELECT version_id FROM assistant_config_versions WHERE scope_key = $1 AND state = 'ACTIVE'", [dealer]);
    const request = { dealershipId: dealer, expectedActiveVersionId: v3, reviewNote: 'v3 is wrong.' };
    expect((await rollbackConfig(t.cloud, adminA, request)).version_id).toBe(v2);
    const retry = await refusal(() => rollbackConfig(t.cloud, adminA, request));
    expect([retry.status, retry.code]).toEqual([409, 'ACTIVE_VERSION_CHANGED']);
    expect(retry.message).toContain(v2);
    expect(await activeNow()).toEqual([{ version_id: v2 }]);
    expect((await getConfigVersion(t.cloud, adminA, v1)).state).toBe('RETIRED');
    // A missing expected version is refused before anything moves.
    const missing = await refusal(() => rollbackConfig(t.cloud, adminA, { dealershipId: dealer, expectedActiveVersionId: ' ', reviewNote: 'x' }));
    expect([missing.status, missing.code]).toEqual([400, 'INVALID_INPUT']);
    expect(await activeNow()).toEqual([{ version_id: v2 }]);
  });

  it('based_on_version_id must be a version of the same scope: the global configuration or this same dealership', async () => {
    const theirs = (await createConfigDraft(t.cloud, adminB, { dealershipId: dealerB, content: { instructions: 'Tenant B hours.' } })).version_id;
    const aGlobal = (await listConfigVersions(t.cloud, platform, { dealershipId: null }))[0]!.version_id;
    const cases: [StaffPrincipal, string | null, string][] = [
      [platform, t.dealershipId, theirs], // a platform admin: an override of another tenant
      [adminA, dealerA2, o1], // the same tenant, another dealership
      [platform, null, o1], // the global configuration, based on an override
      [platform, t.dealershipId, aGlobal], // an override, based on a global version
    ];
    for (const [who, dealershipId, basedOnVersionId] of cases) {
      const content = dealershipId === null ? globalContent('x') : { instructions: 'x' };
      const err = await refusal(() => createConfigDraft(t.cloud, who, { dealershipId, basedOnVersionId, content }));
      expect([err.status, err.code], `${dealershipId} based on ${basedOnVersionId}`).toEqual([400, 'INVALID_INPUT']);
    }
    // A tenant admin cannot even see the other tenant's version.
    expect((await refusal(() => createConfigDraft(t.cloud, adminA, { dealershipId: t.dealershipId, basedOnVersionId: theirs, content: { instructions: 'x' } }))).status).toBe(404);
    expect(await t.cloud.db.query('SELECT count(*)::int AS n FROM assistant_config_versions WHERE based_on_version_id = $1', [theirs])).toEqual([{ n: 0 }]);
    const ok = await createConfigDraft(t.cloud, adminA, { dealershipId: t.dealershipId, basedOnVersionId: o1, content: { instructions: 'Based on o1.' } });
    expect(ok.based_on_version_id).toBe(o1);
  });
});

describe('training-sourced versions (D38)', () => {
  it('cannot activate without the approver name and a review note', async () => {
    const v = await createConfigDraft(t.cloud, platform, {
      dealershipId: null,
      source: 'TRAINING_IMPORT',
      sourceRef: 'export-2026-11-18-starter',
      content: globalContent('Imported: greet, answer, offer a visit.'),
    });
    expect(v).toMatchObject({ source: 'TRAINING_IMPORT', source_ref: 'export-2026-11-18-starter' });
    expect((await refusal(() => activateConfigVersion(t.cloud, platform, v.version_id, { reviewNote: 'Looks good.' }))).code).toBe('APPROVAL_REQUIRED');
    expect((await refusal(() => activateConfigVersion(t.cloud, platform, v.version_id, { reviewNote: 'Looks good.', approvedBy: ' ' }))).code).toBe('APPROVAL_REQUIRED');
    expect((await refusal(() => activateConfigVersion(t.cloud, platform, v.version_id, { reviewNote: '', approvedBy: 'Trainer D' }))).code).toBe('REVIEW_NOTE_REQUIRED');
    expect((await getConfigVersion(t.cloud, platform, v.version_id)).state).toBe('DRAFT');

    const ok = await activateConfigVersion(t.cloud, platform, v.version_id, { reviewNote: 'Approved in review call 2026-11-18.', approvedBy: 'Trainer D' });
    expect(ok).toMatchObject({ state: 'ACTIVE', approved_by: 'Trainer D' });
    const rows = await auditRows('ASSISTANT_CONFIG_ACTIVATED');
    expect(rows.at(-1)!.data).toMatchObject({ version_id: v.version_id, source: 'TRAINING_IMPORT', approved_by: 'Trainer D', review_note: 'Approved in review call 2026-11-18.' });
  });

  it('needs a source reference, and the database refuses an unapproved training activation event', async () => {
    expect((await refusal(() => createConfigDraft(t.cloud, platform, { dealershipId: null, source: 'TRAINING_IMPORT', content: globalContent('x') }))).status).toBe(400);
    const training = (await t.cloud.db.one<{ version_id: string }>("SELECT version_id FROM assistant_config_versions WHERE source = 'TRAINING_IMPORT' LIMIT 1"))!.version_id;
    const event = (id: string, source: string | null) =>
      t.cloud.db.query(
        `INSERT INTO assistant_config_events (event_id, scope_key, action, version_id, version_source, actor_id, review_note)
         VALUES ($1, 'GLOBAL', 'ACTIVATE', $2, $3, $4, 'note')`,
        [id, training, source, platform.userId],
      );
    await expect(event('ace_bad1', 'TRAINING_IMPORT')).rejects.toThrow(/assistant_config_events_training_approval/);
    // Leaving the source out, or naming the wrong one, does not get around it.
    await expect(event('ace_bad2', null)).rejects.toThrow(/assistant_config_events_activation_source/);
    await expect(event('ace_bad3', 'MANUAL')).rejects.toThrow(/assistant_config_events_version_source/);
  });

  it('the database refuses a training version that leaves DRAFT without an approver, whatever the code path', async () => {
    const dealer = (await createDealership(t.cloud, t.tenantId, 'Test Motors A4'))['dealership_id'];
    const v = await createConfigDraft(t.cloud, adminA, {
      dealershipId: dealer, source: 'TRAINING_IMPORT', sourceRef: 'export-2026-11-18-a4', content: { instructions: 'Imported A4.' },
    });
    const setState = (sql: string) => t.cloud.db.query(sql, [v.version_id]);
    for (const sql of [
      "UPDATE assistant_config_versions SET state = 'ACTIVE' WHERE version_id = $1",
      "UPDATE assistant_config_versions SET state = 'RETIRED' WHERE version_id = $1",
      "UPDATE assistant_config_versions SET state = 'ACTIVE', approved_by = ' ' WHERE version_id = $1",
    ]) {
      await expect(setState(sql), sql).rejects.toThrow(/assistant_config_versions_training_approval/);
    }
    expect((await getConfigVersion(t.cloud, adminA, v.version_id)).state).toBe('DRAFT');
    // A manual version needs no approver.
    const manual = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, content: { instructions: 'Manual A4.' } });
    expect(await activateConfigVersion(t.cloud, adminA, manual.version_id, { reviewNote: 'Manual.' })).toMatchObject({ state: 'ACTIVE', approved_by: null });
    // Rolling back to an approved training version keeps its approver, and the database accepts it.
    await activateConfigVersion(t.cloud, adminA, v.version_id, { reviewNote: 'Approved.', approvedBy: 'Trainer D' });
    const other = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, content: { instructions: 'Manual A4 again.' } });
    await activateConfigVersion(t.cloud, adminA, other.version_id, { reviewNote: 'Manual again.' });
    const back = await rollbackConfig(t.cloud, adminA, { dealershipId: dealer, expectedActiveVersionId: other.version_id, reviewNote: 'Back to the approved import.' });
    expect(back).toMatchObject({ version_id: v.version_id, state: 'ACTIVE', source: 'TRAINING_IMPORT', approved_by: 'Trainer D' });
  });
});

describe('training lineage (D38, task ai-4b): a draft derived from a training version needs the approver too', () => {
  it('v3 training draft -> v4 manual draft based on v3 -> activating v4 without an approver is refused', async () => {
    const dealer = (await createDealership(t.cloud, t.tenantId, 'Test Motors A5'))['dealership_id'];
    const draft = (instructions: string, extra: { basedOnVersionId?: string; source?: 'TRAINING_IMPORT'; sourceRef?: string } = {}) =>
      createConfigDraft(t.cloud, adminA, { dealershipId: dealer, ...extra, content: { instructions } });
    const v1 = await draft('Manual A5 one.');
    await activateConfigVersion(t.cloud, adminA, v1.version_id, { reviewNote: 'First.' });
    await draft('Manual A5 two.');
    const v3 = await draft('Imported A5.', { source: 'TRAINING_IMPORT', sourceRef: 'export-2026-11-19-a5' });
    expect(v3).toMatchObject({ version_number: 3, source: 'TRAINING_IMPORT', state: 'DRAFT', approved_by: null });

    // Same content, edited by hand or not: the lineage carries the training label and its export reference.
    const v4 = await draft('Imported A5.', { basedOnVersionId: v3.version_id });
    expect(v4).toMatchObject({ version_number: 4, based_on_version_id: v3.version_id, source: 'TRAINING_IMPORT', source_ref: 'export-2026-11-19-a5' });
    const refused = await refusal(() => activateConfigVersion(t.cloud, adminA, v4.version_id, { reviewNote: 'Only a small edit.' }));
    expect(refused).toMatchObject({ status: 409, code: 'APPROVAL_REQUIRED' });
    expect((await getConfigVersion(t.cloud, adminA, v4.version_id)).state).toBe('DRAFT');
    // The database refuses it too, whatever the code path (the version is TRAINING_IMPORT).
    await expect(t.cloud.db.query("UPDATE assistant_config_versions SET state = 'ACTIVE' WHERE version_id = $1", [v4.version_id]))
      .rejects.toThrow(/assistant_config_versions_training_approval/);

    // An edit of a training version based on it is still training-derived, and so is a draft based on that edit.
    const v5 = await draft('Imported A5, softer.', { basedOnVersionId: v3.version_id });
    expect(v5.source).toBe('TRAINING_IMPORT');
    const v6 = await draft('Imported A5, softer still.', { basedOnVersionId: v5.version_id });
    expect(v6).toMatchObject({ source: 'TRAINING_IMPORT', source_ref: 'export-2026-11-19-a5' });

    // No based_on, but the same content as an unapproved training version of this scope: training too.
    const copy = await draft('Imported A5.');
    expect(copy).toMatchObject({ based_on_version_id: null, source: 'TRAINING_IMPORT', source_ref: 'export-2026-11-19-a5' });
    expect((await refusal(() => activateConfigVersion(t.cloud, adminA, copy.version_id, { reviewNote: 'Copied.' }))).code).toBe('APPROVAL_REQUIRED');

    // The draft audit row names the training version it came from, without the content.
    const created = (await auditRows('ASSISTANT_CONFIG_DRAFT_CREATED')).filter((r) => [v4.version_id, copy.version_id].includes(r.target));
    expect(created.map((r) => r.data)).toEqual([
      expect.objectContaining({ source: 'TRAINING_IMPORT', requested_source: 'MANUAL', training_lineage: { version_id: v3.version_id, reason: 'BASED_ON' } }),
      expect.objectContaining({ source: 'TRAINING_IMPORT', requested_source: 'MANUAL', training_lineage: { version_id: v4.version_id, reason: 'SAME_CONTENT' } }), // v4 is the latest match
    ]);
    expect(JSON.stringify(created)).not.toContain('Imported A5');

    // With the approver's name it activates, recorded as a training version.
    const ok = await activateConfigVersion(t.cloud, adminA, v4.version_id, { reviewNote: 'Reviewed the edit with Trainer D.', approvedBy: 'Trainer D' });
    expect(ok).toMatchObject({ state: 'ACTIVE', source: 'TRAINING_IMPORT', approved_by: 'Trainer D' });
  });

  it('a manual draft with other content and no training base stays MANUAL; training content of another scope does not count', async () => {
    const dealer = (await createDealership(t.cloud, t.tenantId, 'Test Motors A6'))['dealership_id'];
    const other = (await createDealership(t.cloud, t.tenantId, 'Test Motors A7'))['dealership_id'];
    await createConfigDraft(t.cloud, adminA, { dealershipId: other, source: 'TRAINING_IMPORT', sourceRef: 'export-a7', content: { instructions: 'Shared text.' } });
    const manual = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, content: { instructions: 'Shared text.' } });
    expect(manual).toMatchObject({ source: 'MANUAL', source_ref: null });
    const base = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, content: { instructions: 'Hand written.' } });
    const next = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, basedOnVersionId: base.version_id, content: { instructions: 'Hand written, edited.' } });
    expect(next.source).toBe('MANUAL');
    expect(await activateConfigVersion(t.cloud, adminA, next.version_id, { reviewNote: 'Manual edit.' })).toMatchObject({ state: 'ACTIVE', approved_by: null });
  });

  it('content equal to an already approved training version is not relabelled', async () => {
    const dealer = (await createDealership(t.cloud, t.tenantId, 'Test Motors A8'))['dealership_id'];
    const tr = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, source: 'TRAINING_IMPORT', sourceRef: 'export-a8', content: { instructions: 'Approved text.' } });
    await activateConfigVersion(t.cloud, adminA, tr.version_id, { reviewNote: 'Approved.', approvedBy: 'Trainer D' });
    const same = await createConfigDraft(t.cloud, adminA, { dealershipId: dealer, content: { instructions: 'Approved text.' } });
    expect(same.source).toBe('MANUAL');
  });
});

describe('content checks: never a secret', () => {
  it('refuses unknown settings keys, a credential file that is a path or looks like a key, and limits beyond the contract', async () => {
    const bad: unknown[] = [
      { ...globalContent('x').settings, apiKey: 'abc' },
      { ...globalContent('x').settings, credentialFile: '/etc/secret/token' },
      { ...globalContent('x').settings, credentialFile: 'sk-ant-api03-abcdefghijklmnop' },
      { ...globalContent('x').settings, maxDraftChars: CONFIG_LIMITS.maxDraftChars + 1 },
      { ...globalContent('x').settings, timeoutMs: CONFIG_LIMITS.maxTimeoutMs + 1 },
      { ...globalContent('x').settings, provider: 'fake' },
    ];
    for (const settings of bad) {
      const err = await refusal(() => createConfigDraft(t.cloud, platform, { dealershipId: null, content: { ...globalContent('x'), settings } as ConfigContent }));
      expect(err.code).toBe('INVALID_INPUT');
    }
    // A global version needs instructions and the full settings.
    expect((await refusal(() => createConfigDraft(t.cloud, platform, { dealershipId: null, content: { instructions: 'x' } }))).code).toBe('INVALID_INPUT');
    // A replay needs at least one expectation; an example's intent comes from the closed list.
    const noExpect = { ...globalContent('x'), replays: [{ id: 'r1', conversation: [{ from: 'buyer', text: 'hi' }], expect: {} }] };
    expect((await refusal(() => createConfigDraft(t.cloud, platform, { dealershipId: null, content: noExpect as ConfigContent }))).code).toBe('INVALID_INPUT');
    const badIntent = globalContent('x');
    (badIntent.exampleSets![0]!.examples[0] as { intent: string }).intent = 'make_offer';
    expect((await refusal(() => createConfigDraft(t.cloud, platform, { dealershipId: null, content: badIntent }))).code).toBe('INVALID_INPUT');
  });

  it('no audit row carries instructions, example text or settings values', async () => {
    const all = JSON.stringify(await auditRows());
    for (const fragment of ['Be friendly', 'Saturdays', 'Is the 2021 Camry', 'reply-provider.token', 'model-a']) expect(all).not.toContain(fragment);
  });
});

describe('the resolver reads the current version on every call', () => {
  it('a new activation changes the next resolve with nothing else to do (no worker or box change)', async () => {
    const before = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: dealerA2 });
    const v = await createConfigDraft(t.cloud, adminA, { dealershipId: dealerA2, content: { exampleSets: [{ name: 'starter', examples: [] }] } });
    await activateConfigVersion(t.cloud, adminA, v.version_id, { reviewNote: 'No starter examples here.' });
    const after = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: dealerA2 });
    expect(before.ok && before.config.exampleSets[0]!.examples.length).toBe(1);
    // The override's set of the same name replaces the global one.
    expect(after.ok && after.config.exampleSets).toEqual([{ name: 'starter', examples: [] }]);
  });
});
