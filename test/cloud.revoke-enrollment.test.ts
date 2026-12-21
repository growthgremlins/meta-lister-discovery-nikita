import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, DevicePrincipal } from '../src/cloud/context.js';
import type { Db, Row } from '../src/cloud/db/db.js';
import { pauseAccount } from '../src/cloud/services/accounts.js';
import { revokeDevice } from '../src/cloud/services/devices.js';
import { activateEnrollment, expireEnrollments, startEnrollment } from '../src/cloud/services/enrollment.js';
import { addTestAccount, openTestCloud, pairTestDevice, testDatabaseUrl, type TestCloud } from './helpers/cloud.js';

/*
 * Revoking a dealership computer closes its open sign-ins in the same transaction, and flags those accounts
 * NEEDS_ATTENTION with reason DEVICE_REVOKED (not their earlier status), so support sees why. A sign-in that starts
 * after the revoke is refused because the computer is REVOKED.
 * The first block runs on PGlite and on Postgres. The second needs real Postgres (TEST_DATABASE_URL): PGlite has one
 * connection, so two transactions can never overlap there.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t?.close();
});

const accountRow = async (id: string) => (await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [id]))!;
const sessionsOf = (accountId: string) =>
  t.cloud.db.query('SELECT enrollment_id, state, end_reason, ended_at FROM enrollment_sessions WHERE account_id = $1 ORDER BY created_at', [accountId]);
const auditFor = (target: string, action: string) => t.cloud.db.query('SELECT * FROM audit_events WHERE target = $1 AND action = $2', [target, action]);

/** A paired computer with one signed-out account that can start a sign-in. */
async function signedOut(): Promise<{ device: DevicePrincipal; accountId: string }> {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
  return { device, accountId: account.account_id };
}

/** A view of `db` that appends every statement it runs (inside transactions too) to `log`, whitespace collapsed. */
function recordingDb(db: Db, log: string[]): Db {
  const note = (sql: string) => log.push(sql.replace(/\s+/g, ' ').trim());
  return {
    kind: db.kind,
    query: <T = Row>(sql: string, params?: unknown[]) => (note(sql), db.query<T>(sql, params)),
    one: <T = Row>(sql: string, params?: unknown[]) => (note(sql), db.one<T>(sql, params)),
    exec: (sql: string) => (note(sql), db.exec(sql)),
    tx: <T>(fn: (inner: Db) => Promise<T>) => db.tx((inner) => fn(recordingDb(inner, log))),
    close: () => db.close(),
  };
}

describe('revokeDevice and open sign-ins', () => {
  it('start, then revoke: the waiting sign-in closes and its account is flagged DEVICE_REVOKED in the revoke itself', async () => {
    const { device, accountId } = await signedOut();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    expect((await accountRow(accountId)).status).toBe('ENROLLING');

    await revokeDevice(t.cloud, t.admin, device.deviceId);

    const [session] = await sessionsOf(accountId);
    expect(session).toMatchObject({ enrollment_id: enrollment['enrollment_id'], state: 'FAILED', end_reason: 'DEVICE_REVOKED' });
    expect(session!['ended_at']).not.toBeNull();
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
    const [ended] = await auditFor(enrollment['enrollment_id'], 'ENROLLMENT_FAILED');
    expect(ended).toMatchObject({ actor_type: 'staff', actor_id: t.admin.userId });
    expect(ended!['data']).toEqual({ account_id: accountId, reason: 'DEVICE_REVOKED' });
    const [revoked] = await auditFor(device.deviceId, 'DEVICE_REVOKED');
    expect(revoked!['data']['flagged_account_ids']).toContain(accountId);
    expect(revoked!['data']['ended_enrollment_ids']).toEqual([enrollment['enrollment_id']]);

    // The sweep has nothing left to do, and cannot give the account back its earlier status (LOGGED_OUT).
    expect((await expireEnrollments(t.cloud)).map((e) => e.enrollment_id)).not.toContain(enrollment['enrollment_id']);
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('closes a live sign-in the same way, and leaves the other computers alone', async () => {
    const { device, accountId } = await signedOut();
    const bystander = await signedOut();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    await activateEnrollment(t.cloud, device, enrollment['enrollment_id']);
    const { enrollment: untouched } = await startEnrollment(t.cloud, t.admin, bystander.accountId);

    await revokeDevice(t.cloud, t.admin, device.deviceId);

    expect(await sessionsOf(accountId)).toMatchObject([{ state: 'FAILED', end_reason: 'DEVICE_REVOKED' }]);
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
    expect(await sessionsOf(bystander.accountId)).toMatchObject([{ enrollment_id: untouched['enrollment_id'], state: 'REQUESTED' }]);
    expect((await accountRow(bystander.accountId)).status).toBe('ENROLLING');
  });

  it('revoke, then start: the sign-in is refused because the computer is REVOKED', async () => {
    const { device, accountId } = await signedOut();
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    await expect(startEnrollment(t.cloud, t.admin, accountId)).rejects.toMatchObject({ status: 409, code: 'DEVICE_NOT_ACTIVE' });
    expect(await sessionsOf(accountId)).toEqual([]);
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('is one transaction: when the revoke fails, the sign-in stays open and the account ENROLLING', async () => {
    const { device, accountId } = await signedOut();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    await t.cloud.db.exec(`
      CREATE FUNCTION fail_revoke_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.action = 'DEVICE_REVOKED' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_revoke_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_revoke_audit();`);
    try {
      await expect(revokeDevice(t.cloud, t.admin, device.deviceId)).rejects.toThrow(/boom/);
    } finally {
      await t.cloud.db.exec('DROP TRIGGER fail_revoke_audit ON audit_events; DROP FUNCTION fail_revoke_audit();');
    }
    expect(await sessionsOf(accountId)).toMatchObject([{ enrollment_id: enrollment['enrollment_id'], state: 'REQUESTED', end_reason: null }]);
    expect((await accountRow(accountId)).status).toBe('ENROLLING');
    expect((await t.cloud.db.one('SELECT status FROM devices WHERE device_id = $1', [device.deviceId]))!['status']).toBe('ACTIVE');
    expect(await auditFor(enrollment['enrollment_id'], 'ENROLLMENT_FAILED')).toEqual([]);
  });

  it('locks in the documented order: sign-ins, then accounts, then the device, then the jobs, before writing', async () => {
    const { device, accountId } = await signedOut();
    await startEnrollment(t.cloud, t.admin, accountId);
    const log: string[] = [];
    await revokeDevice({ ...t.cloud, db: recordingDb(t.cloud.db, log) }, t.admin, device.deviceId);

    const at = (pattern: RegExp) => log.findIndex((sql) => pattern.test(sql));
    const sessionLock = at(/FROM enrollment_sessions .*FOR UPDATE$/);
    const accountLock = at(/FROM accounts WHERE device_id = \$1 ORDER BY account_id FOR NO KEY UPDATE$/);
    const deviceLock = at(/FROM devices WHERE device_id = \$1 FOR UPDATE$/);
    const jobLock = at(/FROM jobs .*FOR UPDATE OF j$/);
    const firstWrite = at(/^(UPDATE|DELETE|INSERT)\b/);
    expect(log[0]).toMatch(/^SELECT [^;]* FROM devices WHERE device_id = \$1$/);
    expect(sessionLock).toBeGreaterThan(0);
    expect(accountLock).toBeGreaterThan(sessionLock);
    expect(deviceLock).toBeGreaterThan(accountLock);
    expect(jobLock).toBeGreaterThan(deviceLock);
    expect(firstWrite).toBeGreaterThan(jobLock);
  });
});

/* ---------------------------------------------------------------- real Postgres: overlapping transactions ---- */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A view of `inner` whose FIRST transaction stops right after the first statement matching `pattern` until release()
 * is called, keeping every lock it took so far. Later transactions run normally.
 */
function pauseFirstTransactionAfter(inner: Db, pattern: RegExp) {
  let used = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let markPaused!: () => void;
  const paused = new Promise<void>((resolve) => (markPaused = resolve));
  const db: Db = {
    kind: inner.kind,
    query: <T = Row>(sql: string, params?: unknown[]) => inner.query<T>(sql, params),
    one: <T = Row>(sql: string, params?: unknown[]) => inner.one<T>(sql, params),
    exec: (sql: string) => inner.exec(sql),
    close: () => inner.close(),
    tx: <T>(fn: (db: Db) => Promise<T>) =>
      inner.tx(async (tx) => {
        if (used) return fn(tx);
        used = true;
        let waiting = true;
        const after = async <R>(sql: string, result: R): Promise<R> => {
          if (waiting && pattern.test(sql.replace(/\s+/g, ' ').trim())) {
            waiting = false;
            markPaused();
            await released;
          }
          return result;
        };
        const gated: Db = {
          kind: tx.kind,
          query: async <R = Row>(sql: string, params?: unknown[]) => after(sql, await tx.query<R>(sql, params)),
          one: async <R = Row>(sql: string, params?: unknown[]) => after(sql, await tx.one<R>(sql, params)),
          exec: async (sql: string) => after(sql, await tx.exec(sql)),
          tx: <R>(nested: (db: Db) => Promise<R>) => nested(gated),
          close: () => tx.close(),
        };
        return fn(gated);
      }),
  };
  return { cloud: { ...t.cloud, db } as Cloud, paused, release };
}

/** True as soon as another client connection to this database waits for a row lock held by a transaction. */
async function anotherConnectionWaits(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await t.cloud.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND backend_type = 'client backend'
         AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`,
    );
    if ((row?.n ?? 0) > 0) return true;
    await sleep(20);
  }
  return false;
}

const SESSION_LOCK = /FROM enrollment_sessions .*FOR UPDATE$/;
const DEVICE_LOCK = /FROM devices WHERE device_id = \$1 FOR UPDATE$/;
const ACCOUNT_LOCK = /FROM accounts WHERE account_id = \$1 FOR UPDATE$/;

describe.runIf(testDatabaseUrl() !== undefined)('revokeDevice racing startEnrollment (Postgres)', () => {
  it('runs on a real Postgres connection pool', () => {
    expect(t.cloud.db.kind).toBe('pg');
  });

  it('a start that commits after the revoke locked the sign-ins (none yet) is still closed by that revoke', async () => {
    const { device, accountId } = await signedOut();
    const gate = pauseFirstTransactionAfter(t.cloud.db, SESSION_LOCK);
    const revoke = revokeDevice(gate.cloud, t.admin, device.deviceId);
    await gate.paused;
    // The revoke holds no account or device lock yet, so the start runs to its commit.
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    gate.release();
    await revoke;
    expect(await sessionsOf(accountId)).toMatchObject([{ enrollment_id: enrollment['enrollment_id'], state: 'FAILED', end_reason: 'DEVICE_REVOKED' }]);
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('a start that holds the account when the revoke arrives commits first, and the revoke then closes it', async () => {
    const { device, accountId } = await signedOut();
    const gate = pauseFirstTransactionAfter(t.cloud.db, ACCOUNT_LOCK);
    const start = startEnrollment(gate.cloud, t.admin, accountId);
    await gate.paused;
    const revoke = revokeDevice(t.cloud, t.admin, device.deviceId);
    expect(await anotherConnectionWaits()).toBe(true);
    gate.release();
    const { enrollment } = await start;
    await revoke;
    expect(await sessionsOf(accountId)).toMatchObject([{ enrollment_id: enrollment['enrollment_id'], state: 'FAILED', end_reason: 'DEVICE_REVOKED' }]);
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('a start that waits for the revoke and commits after it is refused: the computer is REVOKED', async () => {
    const { device, accountId } = await signedOut();
    const gate = pauseFirstTransactionAfter(t.cloud.db, DEVICE_LOCK);
    const revoke = revokeDevice(gate.cloud, t.admin, device.deviceId);
    await gate.paused;
    const start = startEnrollment(t.cloud, t.admin, accountId).then(
      () => 'STARTED',
      (err: { code?: string }) => err.code,
    );
    expect(await anotherConnectionWaits()).toBe(true);
    gate.release();
    await revoke;
    expect(await start).toBe('DEVICE_NOT_ACTIVE');
    expect(await sessionsOf(accountId)).toEqual([]);
    expect(await accountRow(accountId)).toEqual({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });
});
