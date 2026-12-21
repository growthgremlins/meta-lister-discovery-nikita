import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../src/cloud/db/copy-to-postgres-cli.js';
import { openDb, type Db } from '../src/cloud/db/db.js';
import { copyToPostgres, resetSequences, verifyCopy, type CopyReport } from '../src/cloud/db/copy-to-postgres.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { openTestDb, testDatabaseUrl, testDatabaseUrlFor, type TestDb } from './helpers/cloud.js';

// #452 deliverable 1: copy the cloud database from PGlite into an empty PostgreSQL database, losslessly, proven by
// per-table checksums. Locally both sides are in-memory PGlite; with TEST_DATABASE_URL (CI's Postgres job) both are
// fresh real Postgres databases, so the same file runs against the production driver.

/** A value that must never appear in the report or the progress lines: they carry no row contents. */
const MARKER = 'ROW-CONTENT-MARKER-7c1e';
const TS = '2026-12-11 10:20:30.123456+00';

let source: TestDb;
let target: TestDb;
let src: Db;
let tgt: Db;

beforeEach(async () => {
  source = await openTestDb();
  target = await openTestDb();
  src = source.db;
  tgt = target.db;
  await runMigrations(src);
});

afterEach(async () => {
  await source.close();
  await target.close();
});

const photos = {
  big: randomBytes(3 * 1024 * 1024 + 7),
  empty: Buffer.alloc(0),
  nul: Buffer.from([0x00]),
  mid1: randomBytes(900 * 1024),
  mid2: randomBytes(900 * 1024),
};

/** Rows covering every value shape the cloud stores: jsonb arrays and objects, bytea, timestamptz, numbers, nulls, unicode, text[]. */
async function seed(db: Db): Promise<void> {
  await db.query(`INSERT INTO tenants (tenant_id, name, created_at) VALUES ('ten_a', $1, $2::timestamptz)`, [
    `Zoë Motors 🚗 "quoted" back\\slash ${MARKER}`,
    TS,
  ]);
  await db.query(
    `INSERT INTO dealerships (dealership_id, tenant_id, name, timezone, hidden_at) VALUES ('dlr_a', 'ten_a', $1, 'America/Chicago', 'infinity')`,
    ['Ünïcödé — dealer\nsecond line\ttab'],
  );
  await db.query(
    `INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem, last_heartbeat, inventory_agent_status)
     VALUES ('dev_a', 'ten_a', 'dlr_a', 'box', 'pem', $1::jsonb, $2::jsonb)`,
    ['[1, "two", {"three": [3.10, 12345678901234567890.12345678901234567890, -0, 1e-7]}, null, true]', '{"a": [], "b": {}, "c": "ü\\"x"}'],
  );
  await db.query(
    `INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform, auto_reply)
     VALUES ('acc_a', 'ten_a', 'dlr_a', 'dev_a', 'Sam', 'testmarket', false)`,
  );
  await db.query(
    `INSERT INTO pilot_policies (account_id, tenant_id, dealership_id, allowed_kinds, daily_ramp, active_windows, create_gap_minutes, updated_by)
     VALUES ('acc_a', 'ten_a', 'dlr_a', ARRAY['CREATE_LISTING', 'SEND_REPLY'], '[1, 2, 3]', '[{"from": 540, "to": 1080}]', '[]', 'test')`,
  );
  await db.query(
    `INSERT INTO vehicles (vehicle_id, tenant_id, dealership_id, vin, year, make, model, mileage, price_cents, description, bg_scene, bg_photo_indexes, omit_photo_indexes, updated_at)
     VALUES ('veh_1', 'ten_a', 'dlr_a', '1HGCM82633A004352', 2021, 'Honda', 'Accord', NULL, 2599900, $1, 'showroom', '[1, 3]', '[2]', $2::timestamptz)`,
    [`Clean car.\nTwo lines, emoji 👍, ${MARKER}`, TS],
  );
  let position = 0;
  for (const [name, bytes] of Object.entries(photos)) {
    await db.query(
      `INSERT INTO vehicle_photos (photo_id, tenant_id, vehicle_id, position, sha256, content_type, bytes)
       VALUES ($1, 'ten_a', 'veh_1', $2, $3, 'image/jpeg', $4::bytea)`,
      [`pho_${name}`, position++, createHash('sha256').update(bytes).digest('hex'), bytes],
    );
  }
  // 250 rows: more than one batch at batchRows 100.
  for (let i = 0; i < 250; i++) {
    await db.query(
      `INSERT INTO audit_events (audit_id, tenant_id, actor_type, action, data, at) VALUES ($1, $2, 'system', 'copy.test', $3::jsonb, $4::timestamptz)`,
      [
        `aud_${String(i).padStart(3, '0')}`,
        i % 3 === 0 ? null : 'ten_a',
        JSON.stringify({ i, nested: { list: [i, `${MARKER}-${i}`, null], price: 1.1 }, text: 'naïve café ✓' }),
        `2026-12-11 10:00:00.${String(i).padStart(6, '0')}+00`,
      ],
    );
  }
  await db.query(
    `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, browsers_running)
     VALUES ('dev_a', 'ten_a', 'dlr_a', '2026-12-11 01:02:03.000001+00', 100, 200, 0.1, 0),
            ('dev_a', 'ten_a', 'dlr_a', '2026-12-11 01:02:04+00', 100, 200, 3.4028235e38, 1)`,
  );
  // bigint above 2^53: a JavaScript number would round it.
  await db.query(
    `INSERT INTO staff_users (user_id, tenant_id, email, role, password_hash, totp_last_step) VALUES ('usr_a', NULL, 'ops@dreidas.test', 'platform_admin', 'hash', 9007199254740993)`,
  );
  await db.query(`INSERT INTO staff_login_buckets (address, tokens) VALUES ('1.2.3.4', 0.30000000000000004)`);
  // No primary key, and two identical rows.
  await db.query(
    `INSERT INTO staff_login_failures (email_hash, failed_at) VALUES ('h1', '2026-12-11 01:00:00+00'), ('h1', '2026-12-11 01:00:00+00'), ('h2', '2026-12-11 02:00:00+00')`,
  );
  // A self-reference whose child sorts before its parent: copying in key order needs the foreign keys off.
  const sha = 'a'.repeat(64);
  await db.query(
    `INSERT INTO assistant_config_versions (version_id, scope, scope_key, version_number, source, instructions, settings, example_sets, replays, content_sha256, created_by)
     VALUES ('acv_z', 'GLOBAL', 'GLOBAL', 1, 'MANUAL', 'parent', '{}', '[]', '[]', $1, 'usr_a')`,
    [sha],
  );
  await db.query(
    `INSERT INTO assistant_config_versions (version_id, scope, scope_key, version_number, source, instructions, settings, example_sets, replays, content_sha256, created_by, based_on_version_id)
     VALUES ('acv_a', 'GLOBAL', 'GLOBAL', 2, 'MANUAL', 'child', '{"k": [1, 2]}', '[[]]', '[{"x": null}]', $1, 'usr_a', 'acv_z')`,
    [sha],
  );
}

async function userTables(db: Db): Promise<string[]> {
  const rows = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1`,
  );
  return rows.map((r) => r.relname);
}

function tableResult(report: CopyReport, table: string) {
  const row = report.tables.find((t) => t.table === table);
  if (!row) throw new Error(`no report row for ${table}`);
  return row;
}

describe('copy a PGlite cloud database into an empty PostgreSQL database (#452)', () => {
  it('copies every table, schema_migrations included, and both sides checksum equal', async () => {
    await seed(src);
    const progress: string[] = [];
    const report = await copyToPostgres(src, tgt, { progress: (line) => progress.push(line) });

    expect(report.reasons).toEqual([]);
    expect(report.outcome).toBe('match');
    expect(report.exit_code).toBe(0);
    expect(report.mode).toBe('copy');
    expect(report.replication_role).toBe('replica');
    // Every table of the cloud's schema is in the report, and every one matches.
    expect(report.tables.map((t) => t.table)).toEqual(await userTables(src));
    expect(report.tables).toHaveLength(75); // 73, plus model_spend_days and model_calls (0056, #489)
    expect(report.tables.filter((t) => !t.match)).toEqual([]);
    for (const t of report.tables) {
      expect(t.rows_target).toBe(t.rows_source);
      expect(t.checksum_target).toBe(t.checksum_source);
      expect(t.checksum_source).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(tableResult(report, 'audit_events').rows_source).toBe(250);
    expect(tableResult(report, 'vehicle_photos').rows_source).toBe(5);
    expect(tableResult(report, 'schema_migrations').rows_source).toBe(MIGRATIONS.length);
    expect(tableResult(report, 'staff_login_failures').primary_key).toBeNull();
    expect(report.notes.join('\n')).toContain('staff_login_failures');

    // The values themselves, read back through the driver.
    const big = await tgt.one<{ bytes: Uint8Array }>(`SELECT bytes FROM vehicle_photos WHERE photo_id = 'pho_big'`);
    expect(Buffer.from(big!.bytes).equals(photos.big)).toBe(true);
    const empty = await tgt.one<{ n: number }>(`SELECT octet_length(bytes)::int AS n FROM vehicle_photos WHERE photo_id = 'pho_empty'`);
    expect(empty!.n).toBe(0);
    const asText = (db: Db, sql: string) => db.one<{ v: string }>(sql).then((r) => r?.v);
    for (const sql of [
      `SELECT last_heartbeat::text AS v FROM devices`,
      `SELECT inventory_agent_status::text AS v FROM devices`,
      `SELECT allowed_kinds::text AS v FROM pilot_policies`,
      `SELECT daily_ramp::text AS v FROM pilot_policies`,
      `SELECT bg_photo_indexes::text AS v FROM vehicles`,
      `SELECT name AS v FROM tenants`,
      `SELECT name AS v FROM dealerships`,
      `SELECT hidden_at::text AS v FROM dealerships`,
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS v FROM tenants`,
      `SELECT totp_last_step::text AS v FROM staff_users`,
      `SELECT (tokens = 0.30000000000000004::float8)::text AS v FROM staff_login_buckets`,
      `SELECT string_agg(load1::text, ',' ORDER BY at) AS v FROM device_stats`,
      `SELECT string_agg(applied_at::text || id, ',' ORDER BY id) AS v FROM schema_migrations`,
      `SELECT string_agg(data::text, ',' ORDER BY audit_id) AS v FROM audit_events`,
      `SELECT count(*)::text AS v FROM staff_login_failures WHERE email_hash = 'h1'`,
    ]) {
      expect(await asText(tgt, sql), sql).toBe(await asText(src, sql));
    }
    expect(await asText(tgt, `SELECT totp_last_step::text AS v FROM staff_users`)).toBe('9007199254740993');
    expect(await asText(tgt, `SELECT count(*)::text AS v FROM staff_login_failures WHERE email_hash = 'h1'`)).toBe('2');

    // No row contents in the report or the progress lines.
    const printed = JSON.stringify(report) + progress.join('\n');
    expect(printed).not.toContain(MARKER);
    expect(printed).not.toContain('Zoë');
    expect(progress.length).toBeGreaterThan(0);
  });

  it('copies big tables in several batches, bounded by rows and by bytes', async () => {
    await seed(src);
    const report = await copyToPostgres(src, tgt, { batchRows: 100, batchBytes: 2 * 1024 * 1024 });
    expect(report.outcome).toBe('match');
    // 250 audit rows at 100 per batch.
    expect(tableResult(report, 'audit_events').batches).toBe(3);
    // 5.6 MB of photos at 2 MB per batch: the 3 MB photo alone, the two 900 kB ones together, and the small ones.
    expect(tableResult(report, 'vehicle_photos').batches).toBeGreaterThanOrEqual(3);
    expect(tableResult(report, 'vehicle_photos').match).toBe(true);
  });

  it('pages every table one row at a time: composite keys with a timestamptz, ctid with duplicate rows, a self-reference', async () => {
    await seed(src);
    await src.query(
      `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, browsers_running)
       SELECT 'dev_a', 'ten_a', 'dlr_a', '2026-12-11 01:02:03.000001+00'::timestamptz + make_interval(secs => g * 0.000001), 1, 2, g, 0
       FROM generate_series(1, 20) AS g`,
    );
    const report = await copyToPostgres(src, tgt, { batchRows: 1 });
    expect(report.reasons).toEqual([]);
    expect(report.outcome).toBe('match');
    for (const name of ['device_stats', 'staff_login_failures', 'assistant_config_versions', 'audit_events', 'vehicle_photos']) {
      const t = tableResult(report, name);
      expect(t.rows_source, name).toBeGreaterThan(1);
      expect(t.batches, name).toBe(t.rows_source);
      expect(t.match, name).toBe(true);
    }
    expect(tableResult(report, 'device_stats').rows_source).toBe(22);
    expect(tableResult(report, 'staff_login_failures').rows_target).toBe(3);
  });

  it('accepts a target the cloud has already migrated, as long as its tables are empty', async () => {
    await seed(src);
    await runMigrations(tgt);
    const report = await copyToPostgres(src, tgt);
    expect(report.outcome).toBe('match');
    expect(report.exit_code).toBe(0);
  });

  it('refuses a target with rows, and leaves it untouched', async () => {
    await seed(src);
    await runMigrations(tgt);
    await tgt.query(`INSERT INTO tenants (tenant_id, name) VALUES ('ten_existing', 'Existing')`);
    const report = await copyToPostgres(src, tgt);
    expect(report.outcome).toBe('refused');
    expect(report.exit_code).toBe(2);
    expect(report.reasons.join('\n')).toContain('tenants');
    expect(report.tables).toEqual([]);
    expect(await tgt.query(`SELECT tenant_id FROM tenants`)).toEqual([{ tenant_id: 'ten_existing' }]);
  });

  it('refuses a target with a table our migrations do not create', async () => {
    await seed(src);
    await tgt.exec(`CREATE TABLE stranger (x integer)`);
    const report = await copyToPostgres(src, tgt);
    expect(report.outcome).toBe('refused');
    expect(report.exit_code).toBe(2);
    expect(report.reasons.join('\n')).toContain('stranger');
    expect(await userTables(tgt)).toEqual(['stranger']);
  });

  it('refuses a source whose migrations are not exactly the ones this code knows, and prints the difference', async () => {
    await seed(src);
    const last = MIGRATIONS[MIGRATIONS.length - 1]!.id;
    await src.query(`DELETE FROM schema_migrations WHERE id = $1`, [last]);
    await src.query(`INSERT INTO schema_migrations (id) VALUES ('9999_from_a_newer_cloud')`);
    const report = await copyToPostgres(src, tgt);
    expect(report.outcome).toBe('refused');
    expect(report.exit_code).toBe(2);
    const reasons = report.reasons.join('\n');
    expect(reasons).toContain(last);
    expect(reasons).toContain('9999_from_a_newer_cloud');
    // Nothing was created on the target.
    expect(await userTables(tgt)).toEqual([]);
  });

  it('refuses a source that is not a cloud database', async () => {
    const empty = await openTestDb();
    try {
      const report = await copyToPostgres(empty.db, tgt);
      expect(report.outcome).toBe('refused');
      expect(report.reasons.join('\n')).toContain('schema_migrations');
      expect(await userTables(tgt)).toEqual([]);
    } finally {
      await empty.close();
    }
  });

  it('a copy that fails part-way leaves the target empty, reports no row contents, and a second run succeeds', async () => {
    await seed(src);
    await runMigrations(tgt);
    // Something the migrations do not have, which one source row breaks.
    await tgt.exec(`ALTER TABLE audit_events ADD CONSTRAINT copy_test_breaker CHECK (audit_id <> 'aud_200')`);
    const failed = await copyToPostgres(src, tgt, { batchRows: 100 });
    expect(failed.outcome).toBe('failed');
    expect(failed.exit_code).toBe(1);
    expect(failed.reasons.join('\n')).toContain('audit_events');
    expect(JSON.stringify(failed)).not.toContain(MARKER);
    expect(JSON.stringify(failed)).not.toContain('aud_200');
    // One transaction: nothing of the failed run stays.
    expect(await tgt.one(`SELECT 1 AS x FROM tenants`)).toBeUndefined();
    expect(await tgt.one(`SELECT 1 AS x FROM audit_events`)).toBeUndefined();

    await tgt.exec(`ALTER TABLE audit_events DROP CONSTRAINT copy_test_breaker`);
    const retried = await copyToPostgres(src, tgt);
    expect(retried.outcome).toBe('match');
  });
});

describe('--verify-only (#452)', () => {
  it('matches right after a copy, and finds a row changed in the target afterwards', async () => {
    await seed(src);
    expect((await copyToPostgres(src, tgt)).outcome).toBe('match');

    const clean = await verifyCopy(src, tgt);
    expect(clean.mode).toBe('verify-only');
    expect(clean.outcome).toBe('match');
    expect(clean.exit_code).toBe(0);
    expect(clean.tables.every((t) => t.copy_ms === null && t.batches === null)).toBe(true);

    // One jsonb element in one row.
    await tgt.query(`UPDATE audit_events SET data = jsonb_set(data, '{nested,price}', '1.10') WHERE audit_id = 'aud_042'`);
    const changed = await verifyCopy(src, tgt);
    expect(changed.outcome).toBe('mismatch');
    expect(changed.exit_code).toBe(1);
    expect(changed.tables.filter((t) => !t.match).map((t) => t.table)).toEqual(['audit_events']);
    const audit = tableResult(changed, 'audit_events');
    expect(audit.rows_target).toBe(audit.rows_source);
    expect(audit.checksum_target).not.toBe(audit.checksum_source);
  });

  it('finds one changed byte in a photo and a missing row', async () => {
    await seed(src);
    expect((await copyToPostgres(src, tgt)).outcome).toBe('match');
    await tgt.query(`UPDATE vehicle_photos SET bytes = set_byte(bytes, 1000, (get_byte(bytes, 1000) + 1) % 256) WHERE photo_id = 'pho_big'`);
    await tgt.query(`DELETE FROM staff_login_failures WHERE email_hash = 'h2'`);
    const changed = await verifyCopy(src, tgt);
    expect(changed.outcome).toBe('mismatch');
    expect(changed.tables.filter((t) => !t.match).map((t) => t.table)).toEqual(['staff_login_failures', 'vehicle_photos']);
    expect(tableResult(changed, 'staff_login_failures').rows_target).toBe(2);
  });
});

describe('sequences (#452)', () => {
  it('sets every sequence owned by a column to that column’s maximum', async () => {
    const scratch = await openTestDb();
    try {
      const db = scratch.db;
      await db.exec(`CREATE TABLE seq_full (id serial PRIMARY KEY); CREATE TABLE seq_empty (id serial PRIMARY KEY)`);
      await db.exec(`INSERT INTO seq_full (id) VALUES (5), (42), (7)`);
      await db.tx((tx) => resetSequences(tx));
      expect(await db.one(`SELECT nextval('seq_full_id_seq')::int AS n`)).toEqual({ n: 43 });
      expect(await db.one(`SELECT nextval('seq_empty_id_seq')::int AS n`)).toEqual({ n: 1 });
    } finally {
      await scratch.close();
    }
  });
});

describe('the command line (#452)', () => {
  function captureIo(env: Record<string, string | undefined> = {}): CliIo & { out: () => string; err: () => string } {
    let out = '';
    let err = '';
    return {
      stdout: (t) => void (out += t),
      stderr: (t) => void (err += t),
      env,
      out: () => out,
      err: () => err,
    };
  }
  const scratchDir = () => mkdtempSync(path.join(os.tmpdir(), 'meta-lister-copy-pg-'));

  /** A file-backed PGlite cloud database, migrated and seeded, closed again (one process per folder). */
  async function pgliteFolder(): Promise<string> {
    const dir = path.join(scratchDir(), 'pglite');
    const db = await openDb({ kind: 'pglite', dataDir: dir });
    await runMigrations(db);
    await seed(db);
    await db.close();
    return dir;
  }

  it('--help prints the usage', async () => {
    const io = captureIo();
    expect(await runCli(['--help'], io)).toBe(0);
    expect(io.out()).toContain('--verify-only');
  });

  it('refuses (exit 2) without --from, and never echoes a URL typed in the wrong place', async () => {
    const io = captureIo();
    expect(await runCli(['--to', 'postgres://copy:s3cret-pw@127.0.0.1:5432/x'], io)).toBe(2);
    expect(JSON.parse(io.out()).outcome).toBe('refused');
    const stray = captureIo();
    expect(await runCli(['postgres://copy:s3cret-pw@127.0.0.1:5432/x'], stray)).toBe(2);
    expect(stray.out() + stray.err()).not.toContain('s3cret-pw');
  });

  it('refuses a --from folder that holds no database, and creates none there', async () => {
    const dir = scratchDir();
    const io = captureIo();
    expect(await runCli(['--from', dir, '--to', 'postgres://copy:s3cret-pw@127.0.0.1:5432/x'], io)).toBe(2);
    expect(JSON.parse(io.out()).reasons.join('\n')).toContain('PG_VERSION');
    expect(readdirSync(dir)).toEqual([]);
    expect(io.out() + io.err()).not.toContain('s3cret-pw');
  });

  it('refuses a target that is not a postgres URL, an unset --to-env and both --to and --to-env', async () => {
    const dir = await pgliteFolder();
    for (const args of [
      ['--to', 'mysql://copy:s3cret-pw@127.0.0.1/x'],
      ['--to-env', 'COPY_TEST_UNSET_URL'],
      ['--to', 'postgres://copy:s3cret-pw@127.0.0.1/x', '--to-env', 'X'],
      ['--to', 'postgres://copy:s3cret-pw@127.0.0.1/x', '--batch-rows', '0'],
    ]) {
      const io = captureIo();
      expect(await runCli(['--from', dir, ...args], io), args.join(' ')).toBe(2);
      expect(io.out() + io.err()).not.toContain('s3cret-pw');
    }
  });

  it('reports a target it cannot reach as failed (exit 1), without the password or row contents', async () => {
    const dir = await pgliteFolder();
    const io = captureIo({ COPY_TEST_URL: 'postgres://copy:s3cret-pw@127.0.0.1:1/none' });
    expect(await runCli(['--from', dir, '--to-env', 'COPY_TEST_URL'], io)).toBe(1);
    const report = JSON.parse(io.out()) as CopyReport;
    expect(report.outcome).toBe('failed');
    expect(io.out() + io.err()).not.toContain('s3cret-pw');
    expect(io.out() + io.err()).not.toContain(MARKER);
  });

  it.skipIf(!testDatabaseUrl())('copies a PGlite folder into real Postgres and verifies it (TEST_DATABASE_URL only)', async () => {
    const dir = await pgliteFolder();
    // `target` is a fresh database on the TEST_DATABASE_URL server: its URL is the admin URL pointed at it.
    const url = testDatabaseUrlFor(testDatabaseUrl()!, target.databaseName!);
    const io = captureIo({ COPY_TEST_URL: url });
    expect(await runCli(['--from', dir, '--to-env', 'COPY_TEST_URL', '--batch-rows', '100', '--batch-mb', '2'], io)).toBe(0);
    const report = JSON.parse(io.out()) as CopyReport;
    expect(report.outcome).toBe('match');
    expect(report.tables).toHaveLength(75); // 73, plus model_spend_days and model_calls (0056, #489)
    expect(io.out() + io.err()).not.toContain(MARKER);
    const verify = captureIo({ COPY_TEST_URL: url });
    expect(await runCli(['--from', dir, '--to-env', 'COPY_TEST_URL', '--verify-only'], verify)).toBe(0);
    expect((JSON.parse(verify.out()) as CopyReport).outcome).toBe('match');
  });
});
