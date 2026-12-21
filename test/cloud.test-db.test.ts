import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { assertLocalTestServer, openTestDb, testDatabaseUrl, testDatabaseUrlFor } from './helpers/cloud.js';

describe('test database URL rules', () => {
  it('points the per-test database URL at the new database and keeps user, host, port and options', () => {
    expect(testDatabaseUrlFor('postgres://ci:pw@localhost:5432/postgres?sslmode=disable', 'meta_lister_test_abc')).toBe(
      'postgres://ci:pw@localhost:5432/meta_lister_test_abc?sslmode=disable',
    );
  });

  it('accepts only a Postgres server on this machine, because the tests create and drop databases on it', () => {
    for (const url of ['postgres://u@localhost/postgres', 'postgres://u@LOCALHOST/postgres', 'postgres://u@127.0.0.1:5432/postgres', 'postgres://u@[::1]:5432/postgres']) {
      expect(() => assertLocalTestServer(url)).not.toThrow();
    }
    let message = '';
    try {
      assertLocalTestServer('postgres://u:secret@db.example.com:5432/app');
    } catch (err) {
      message = String(err);
    }
    expect(message).toMatch(/only name a Postgres server on this machine/);
    expect(message).not.toContain('secret'); // the error names the host, never the password
  });
});

describe.runIf(testDatabaseUrl() === undefined)('without TEST_DATABASE_URL', () => {
  it('uses an in-memory PGlite database', async () => {
    const testDb = await openTestDb();
    try {
      expect(testDb.db.kind).toBe('pglite');
      expect(testDb.databaseName).toBeNull();
    } finally {
      await testDb.close();
    }
  });
});

describe.runIf(testDatabaseUrl() !== undefined)('with TEST_DATABASE_URL (real Postgres)', () => {
  it('creates a separate fresh database for every call and drops it on close', async () => {
    const a = await openTestDb();
    const b = await openTestDb();
    try {
      expect(a.db.kind).toBe('pg');
      expect(a.databaseName).not.toBe(b.databaseName);
      expect((await a.db.one<{ name: string }>('SELECT current_database() AS name'))?.name).toBe(a.databaseName);
      await a.db.exec('CREATE TABLE only_in_a (id int)');
      expect(await b.db.one("SELECT 1 FROM information_schema.tables WHERE table_name = 'only_in_a'")).toBeUndefined();
    } finally {
      await a.close();
      await b.close();
    }
    expect(await databaseExists(a.databaseName!)).toBe(false);
    expect(await databaseExists(b.databaseName!)).toBe(false);
  });
});

async function databaseExists(name: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    return (await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1;
  } finally {
    await client.end();
  }
}
