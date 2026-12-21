import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import type { JobEnvelope } from '../src/shared/protocol.js';
import { Journal } from '../src/worker/journal.js';
import { leaseDeadline, leaseStillValid, verifyEnvelope } from '../src/worker/lease.js';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-worker-test-'));
  dirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const cloudKey = generateEd25519();
const config = defaultConfig(cloudKey);

function envelope(overrides: Partial<JobEnvelope> = {}, payload: unknown = { n: 1 }): JobEnvelope {
  const base = {
    envelope_version: 1 as const,
    job_id: 'job_test1',
    operation_id: 'op_test1',
    kind: 'CREATE_LISTING' as const,
    tenant_id: 'ten_a',
    dealership_id: 'dlr_a',
    device_id: 'dev_a',
    account_id: 'acc_a',
    attempt_no: 1,
    payload,
    payload_hash: sha256Hex(canonicalJson(payload)),
    ...overrides,
  };
  const lease = signLease(config, {
    job_id: base.job_id,
    attempt_no: base.attempt_no,
    device_id: base.device_id,
    account_id: base.account_id,
    operation_id: base.operation_id,
    payload_hash: base.payload_hash,
    issued_at: '2026-11-06T10:00:00.000Z',
    expires_at: '2026-11-06T10:01:00.000Z',
  });
  return { ...base, lease };
}

describe('attempt journal', () => {
  it('keeps attempts on disk across a close and reopen', () => {
    const file = path.join(tempDir(), 'journal.db');
    const journal = new Journal(file);
    journal.prepare(envelope());
    journal.markMaybeSent('job_test1', 1);
    journal.close();

    const reopened = new Journal(file);
    expect(reopened.get('job_test1', 1)).toMatchObject({ state: 'MAYBE_SENT', account_id: 'acc_a', kind: 'CREATE_LISTING' });
    reopened.close();
  });

  it('records an attempt once even if it is prepared twice', () => {
    const journal = new Journal(path.join(tempDir(), 'journal.db'));
    journal.prepare(envelope());
    journal.markMaybeSent('job_test1', 1);
    journal.prepare(envelope());
    expect(journal.get('job_test1', 1)?.state).toBe('MAYBE_SENT');
    journal.close();
  });

  it('after a crash, treats never-sent attempts as not sent and possibly-sent ones as unknown', () => {
    const journal = new Journal(path.join(tempDir(), 'journal.db'));
    journal.prepare(envelope({ job_id: 'job_prepared' }));
    journal.prepare(envelope({ job_id: 'job_maybe' }));
    journal.markMaybeSent('job_maybe', 1);
    journal.prepare(envelope({ job_id: 'job_done' }));
    journal.finalize('job_done', 1, { outcome: 'VERIFIED', result: { ok: true } });

    const recovered = journal.recover();
    expect(recovered.map((r) => [r.job_id, r.outcome, r.reason]).sort()).toEqual([
      ['job_maybe', 'UNKNOWN', 'WORKER_RESTART_AFTER_POSSIBLE_SEND'],
      ['job_prepared', 'FAILED_NOT_SENT', 'WORKER_RESTART_BEFORE_SEND'],
    ]);
    expect(journal.unreported().map((r) => r.job_id).sort()).toEqual(['job_done', 'job_maybe', 'job_prepared']);
    journal.close();
  });

  it('keeps a finished attempt in the report queue until the cloud acknowledges it', () => {
    const journal = new Journal(path.join(tempDir(), 'journal.db'));
    journal.prepare(envelope());
    journal.finalize('job_test1', 1, { outcome: 'FAILED_NOT_SENT', reason: 'BEGIN_SEND_UNACKED' });
    expect(journal.unreported()).toHaveLength(1);
    journal.markReported('job_test1', 1);
    expect(journal.unreported()).toHaveLength(0);
    expect(journal.get('job_test1', 1)).toMatchObject({ state: 'FINAL', outcome: 'FAILED_NOT_SENT', reason: 'BEGIN_SEND_UNACKED' });
    journal.close();
  });

  it('refuses to mark an attempt possibly-sent unless it was prepared', () => {
    const journal = new Journal(path.join(tempDir(), 'journal.db'));
    expect(() => journal.markMaybeSent('job_missing', 1)).toThrow(/not prepared/);
    journal.close();
  });

  it('attemptsFor returns every attempt of one job ordered by attempt_no, none of another job, and [] for an unknown job', () => {
    const journal = new Journal(path.join(tempDir(), 'journal.db'));
    journal.prepare(envelope({ job_id: 'job_a', attempt_no: 3 }));
    journal.prepare(envelope({ job_id: 'job_a', attempt_no: 1 }));
    journal.prepare(envelope({ job_id: 'job_a', attempt_no: 2 }));
    journal.prepare(envelope({ job_id: 'job_b', attempt_no: 1 }));
    expect(journal.attemptsFor('job_a').map((r) => [r.job_id, r.attempt_no])).toEqual([['job_a', 1], ['job_a', 2], ['job_a', 3]]);
    expect(journal.attemptsFor('job_b').map((r) => r.attempt_no)).toEqual([1]);
    expect(journal.attemptsFor('job_missing')).toEqual([]);
    journal.close();
  });
});

describe('envelope and lease checks', () => {
  it('accepts an envelope the cloud signed for this device', () => {
    expect(verifyEnvelope(envelope(), cloudKey.publicKeyPem, 'dev_a')).toEqual({ ok: true });
  });

  it('rejects a payload that does not match its hash', () => {
    const env = { ...envelope(), payload: { n: 2 } };
    expect(verifyEnvelope(env, cloudKey.publicKeyPem, 'dev_a')).toEqual({ ok: false, reason: 'PAYLOAD_HASH_MISMATCH' });
  });

  it('rejects a lease signed by another key', () => {
    expect(verifyEnvelope(envelope(), generateEd25519().publicKeyPem, 'dev_a')).toEqual({ ok: false, reason: 'BAD_LEASE_SIGNATURE' });
  });

  it('rejects an envelope addressed to another device', () => {
    expect(verifyEnvelope(envelope(), cloudKey.publicKeyPem, 'dev_other')).toEqual({ ok: false, reason: 'WRONG_DEVICE' });
  });

  it('measures the lease by its length from when it arrived, so a wrong wall clock cannot stretch it', () => {
    const lease = envelope().lease; // 60 seconds long
    const deadline = leaseDeadline(lease, 1000);
    expect(deadline).toBe(61_000);
    expect(leaseStillValid(deadline, 2000, 50_000)).toBe(true);
    expect(leaseStillValid(deadline, 2000, 59_500)).toBe(false); // inside the safety margin
  });
});
