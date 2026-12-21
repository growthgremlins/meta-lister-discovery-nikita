import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { ProfileOwnershipError, UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { WorkerRunner } from '../src/worker/runner.js';

type Internals = {
  accounts: Map<string, { status: string }>;
  busy: Set<string>;
  enrolling: Set<string>;
  heartbeat(): Promise<void>;
};

interface Harness {
  runner: WorkerRunner;
  internals: Internals;
  closes: string[];
  logs: { level: string; msg: string }[];
  respond(accounts: { account_id: string; status: string }[]): void;
  releaseClose(): void;
  states: Map<string, 'RUNNING' | 'STOPPED'>;
}

function harness(): Harness {
  let response: { account_id: string; status: string }[] = [];
  let gate: (() => void) | undefined;
  const closes: string[] = [];
  const states = new Map<string, 'RUNNING' | 'STOPPED'>();
  const logs: { level: string; msg: string }[] = [];
  const deps = {
    client: { heartbeat: async () => ({ accounts: response, enrollments: [] }) },
    journal: { recover: () => [], unreported: () => [] },
    browsers: {
      state: (id: string) => states.get(id) ?? 'RUNNING',
      close: (id: string) => {
        closes.push(id);
        return new Promise<void>((resolve) => (gate = resolve));
      },
      closeAll: async () => undefined,
    },
    logger: { log: (level: string, msg: string) => void logs.push({ level, msg }) },
  };
  const runner = new WorkerRunner(deps as never, { pollMs: 10, heartbeatMs: 1, maxConcurrent: 1, agentVersion: 't' });
  return {
    runner,
    internals: runner as unknown as Internals,
    closes,
    logs,
    respond: (a) => void (response = a),
    releaseClose: () => gate?.(),
    states,
  };
}

const ready = (id: string) => ({ account_id: id, status: 'READY' });

describe('ADR-08 revocation in the runner', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('an account with no open browser causes no close and no log, however often it is listed', async () => {
    const h = harness();
    h.states.set('acc_p', 'STOPPED');
    h.respond([{ account_id: 'acc_p', status: 'PENDING_ENROLLMENT' }]);
    await h.internals.heartbeat();
    for (let i = 0; i < 3; i++) await h.internals.heartbeat();
    expect(h.closes).toEqual([]);
    expect(h.logs.filter((l) => l.msg.startsWith('ACCOUNT_REVOKE'))).toEqual([]);
  });

  it('keeps revocation pending for a busy account until its browser opens, then closes it once idle', async () => {
    const h = harness();
    h.states.set('acc_r', 'STOPPED');
    h.respond([ready('acc_r')]);
    await h.internals.heartbeat();
    h.internals.busy.add('acc_r'); // the job is launching
    h.respond([]); // disabled meanwhile
    await h.internals.heartbeat();
    expect(h.closes).toEqual([]);
    h.states.set('acc_r', 'RUNNING'); // the browser opened
    await h.internals.heartbeat();
    expect(h.closes).toEqual([]);
    h.internals.busy.delete('acc_r');
    await h.internals.heartbeat();
    expect(h.closes).toEqual(['acc_r']);
    h.releaseClose();
  });

  it('an account disabled while its sign-in ran is closed at the next heartbeat after the sign-in ends', async () => {
    const h = harness();
    h.respond([{ account_id: 'acc_e', status: 'ENROLLING' }]);
    await h.internals.heartbeat();
    h.internals.enrolling.add('acc_e'); // sign-in running
    h.respond([]); // disabled meanwhile: absent from the list, still protected by enrolling
    await h.internals.heartbeat();
    expect(h.closes).toEqual([]);
    h.internals.enrolling.delete('acc_e');
    (h.runner as unknown as { enrollmentEnded: Set<string> }).enrollmentEnded.add('acc_e');
    h.states.set('acc_e', 'RUNNING');
    await h.internals.heartbeat();
    expect(h.closes).toEqual(['acc_e']);
    h.releaseClose();
  });

  it('closes an idle revoked account', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    expect(h.runner.isAuthorized('acc_1')).toBe(true);
    h.respond([]);
    await h.internals.heartbeat();
    expect(h.runner.isAuthorized('acc_1')).toBe(false);
    expect(h.closes).toEqual(['acc_1']);
    expect(h.logs.some((l) => l.msg.startsWith('ACCOUNT_REVOKED'))).toBe(true);
    h.releaseClose();
  });

  it('a close that never finishes does not block the heartbeat, and is not started twice', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    h.respond([]);
    await h.internals.heartbeat();
    await h.internals.heartbeat();
    expect(h.closes).toEqual(['acc_1']);
    h.releaseClose();
  });

  it('a status other than READY is a revocation too', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    h.respond([{ account_id: 'acc_1', status: 'SUSPENDED' }]);
    await h.internals.heartbeat();
    expect(h.closes).toEqual(['acc_1']);
    h.releaseClose();
  });

  it('waits for a busy one, closes after the task settles, logs ACCOUNT_REVOKE_PENDING once after 60 s', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    h.internals.busy.add('acc_1');
    h.respond([]);
    await h.internals.heartbeat();
    expect(h.closes).toEqual([]);
    expect(h.logs.filter((l) => l.msg === 'ACCOUNT_REVOKE_PENDING')).toHaveLength(0);
    vi.setSystemTime(Date.now() + 61_000);
    await h.internals.heartbeat();
    await h.internals.heartbeat();
    expect(h.logs.filter((l) => l.msg === 'ACCOUNT_REVOKE_PENDING')).toHaveLength(1);
    expect(h.closes).toEqual([]);
    h.internals.busy.delete('acc_1');
    await h.internals.heartbeat();
    expect(h.closes).toEqual(['acc_1']);
    h.releaseClose();
  });

  it('an enrolling account is authorized and is not closed', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    h.internals.enrolling.add('acc_1');
    h.respond([{ account_id: 'acc_1', status: 'ENROLLING' }]);
    await h.internals.heartbeat();
    expect(h.runner.isAuthorized('acc_1')).toBe(true);
    expect(h.closes).toEqual([]);
  });

  it('an account that becomes authorized again drops its pending revocation', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    h.internals.busy.add('acc_1');
    h.respond([]);
    await h.internals.heartbeat();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    h.internals.busy.delete('acc_1');
    await h.internals.heartbeat();
    expect(h.closes).toEqual([]);
  });
});

describe('assertOwnership refuses revoked', () => {
  let dir: string;
  let sup: BrowserSupervisor | undefined;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'rv-'));
    mkdirSync(path.join(dir, 'acc_1'), { mode: 0o700 });
  });
  afterEach(async () => {
    await sup?.closeAll().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('throws NOT_AUTHORIZED once the runner no longer lists the account', async () => {
    const h = harness();
    h.respond([ready('acc_1')]);
    await h.internals.heartbeat();
    const ctx = { on: () => undefined, close: async () => undefined, browser: () => null };
    vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx as never);
    sup = new BrowserSupervisor(dir, { headless: true, guard: new UnsafeDevelopmentProfileGuard(), authorize: h.runner.isAuthorized } as never);
    await sup.context('acc_1');
    expect(() => sup!.assertOwnership('acc_1')).not.toThrow();
    h.respond([]);
    await h.internals.heartbeat();
    expect(() => sup!.assertOwnership('acc_1')).toThrow(ProfileOwnershipError);
    expect(() => sup!.assertOwnership('acc_1')).toThrow(/NOT_AUTHORIZED/);
    h.releaseClose();
  });
});
