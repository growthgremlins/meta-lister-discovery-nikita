import type { BrowserContext, Worker } from 'playwright';
import { describe, expect, it } from 'vitest';
import { ACT_STALE_MARGIN_MS, ActionDefiniteFailureError, ActionOutcomeUnknownError, createExtensionBridge, type BridgeEnvelope } from '../src/worker/extension/bridge.js';
import { ExtensionError } from '../src/worker/extension/spec.js';
import { createAttemptScope, createInspectionScope, createTestScope } from '../src/worker/operator/scopes.js';
import { fixtureSpec } from './fixtures/extensions/cycle2-synthetic-constants.js';

type Behavior = (env: BridgeEnvelope, call: number) => Promise<unknown> | unknown;
function fakeWorker(behavior: Behavior) {
  let calls = 0;
  const sent: BridgeEnvelope[] = [];
  const w = {
    url: () => 'chrome-extension://x/sw.js',
    on: () => w,
    evaluate: async (fn: unknown, env: unknown) => {
      calls += 1;
      sent.push(env as BridgeEnvelope);
      const g = globalThis as unknown as { __dreidasHandle?: unknown };
      const prev = g.__dreidasHandle;
      g.__dreidasHandle = (e: unknown) => behavior(e as BridgeEnvelope, calls);
      try {
        return await (fn as (a: unknown) => unknown)(env);
      } finally {
        g.__dreidasHandle = prev;
      }
    },
    get calls() {
      return calls;
    },
    sent,
  };
  return w;
}
const echo = (env: BridgeEnvelope, body: unknown = {}) => ({ ...env, body });
const ctx = {} as BrowserContext;
const mk = (w: ReturnType<typeof fakeWorker>) =>
  createExtensionBridge(ctx, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker, retryDelayMs: 1 });

describe('bridge act(): exactly once, never retried', () => {
  it('delivers one v1 envelope and returns the matching reply', async () => {
    const w = fakeWorker((env) => echo(env, { done: true }));
    const bridge = await mk(w);
    const r = await bridge.act(createAttemptScope('j1', 1), 'listing.run', { op: 'create' });
    expect(r.body).toEqual({ done: true });
    expect(w.calls).toBe(1);
    expect(w.sent[0]).toMatchObject({ v: 1, kind: 'listing.run', body: { op: 'create' } });
  });

  it('refuses a consumed scope and sends nothing the second time', async () => {
    const w = fakeWorker((env) => echo(env));
    const bridge = await mk(w);
    const scope = createAttemptScope('j1', 1);
    await bridge.act(scope, 'reply.send', {});
    await expect(bridge.act(scope, 'reply.send', {})).rejects.toBeInstanceOf(ActionDefiniteFailureError);
    expect(w.calls).toBe(1);
  });

  it('refuses a non-attempt scope and an unknown action kind, sending nothing', async () => {
    const w = fakeWorker((env) => echo(env));
    const bridge = await mk(w);
    await expect(bridge.act(createTestScope() as never, 'listing.run', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(bridge.act({} as never, 'listing.run', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(bridge.act(createAttemptScope('j', 1), 'ping' as never, {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(w.calls).toBe(0);
  });

  it('a timeout gives UNKNOWN and no second send', async () => {
    const w = fakeWorker(() => new Promise(() => undefined));
    const bridge = await mk(w);
    const err = await bridge.act(createAttemptScope('j', 1), 'listing.run', {}, 1001).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((err as ActionOutcomeUnknownError).code).toBe('UNKNOWN');
    await new Promise((r) => setTimeout(r, 30));
    expect(w.calls).toBe(1);
  });

  it('a service-worker restart mid-action gives UNKNOWN with no resend', async () => {
    const w = fakeWorker(() => {
      throw new Error('Target closed');
    });
    const bridge = await mk(w);
    await expect(bridge.act(createAttemptScope('j', 1), 'listing.run', {})).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(w.calls).toBe(1);
  });

  it('a timeout with restart evidence (boot id changed) is still UNKNOWN, never resent', async () => {
    let boot = 'B1';
    let runs = 0;
    const w = fakeWorker((env) => {
      if (env.kind === 'read_state') return echo(env, { boot_id: boot });
      runs += 1;
      return new Promise(() => undefined);
    });
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => w as unknown as Worker,
      wakeOnTimeout: async () => void (boot = 'B2'),
    });
    await expect(bridge.act(createAttemptScope('j', 1), 'listing.run', {}, 1001)).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(runs).toBe(1);
  });

  it.each([
    ['correlation', (env: BridgeEnvelope) => ({ ...env, correlation_id: 'other' })],
    ['nonce', (env: BridgeEnvelope) => ({ ...env, nonce: 'bad' })],
    ['kind', (env: BridgeEnvelope) => ({ ...env, kind: 'reply.send' })],
    ['shape', () => undefined],
  ])('a %s mismatch gives UNKNOWN', async (_n, behavior) => {
    const w = fakeWorker(behavior as Behavior);
    const bridge = await mk(w);
    await expect(bridge.act(createAttemptScope('j', 1), 'listing.run', {})).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(w.calls).toBe(1);
  });

  it('UNSUPPORTED and performed:false replies are definite failures; an unproven error is UNKNOWN', async () => {
    const mkErr = async (body: unknown) => {
      const w = fakeWorker((env) => echo(env, body));
      return (await mk(w)).act(createAttemptScope('j', 1), 'listing.run', {}).catch((e: unknown) => e);
    };
    const a = await mkErr({ error: 'UNSUPPORTED' });
    expect(a).toBeInstanceOf(ActionDefiniteFailureError);
    expect(a).not.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(await mkErr({ error: 'NO_KEY', performed: false })).toBeInstanceOf(ActionDefiniteFailureError);
    expect(await mkErr({ error: 'SOMETHING' })).toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it('an unavailable worker before the send is a definite failure (nothing sent)', async () => {
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => {
        throw new ExtensionError('EXTENSION_NOT_LOADED', 'gone');
      },
    });
    await expect(bridge.act(createAttemptScope('j', 1), 'listing.run', {})).rejects.toBeInstanceOf(ActionDefiniteFailureError);
  });
});

describe('bridge act(): not_after (stale-action guard)', () => {
  it('the margin is 1000 ms', () => {
    expect(ACT_STALE_MARGIN_MS).toBe(1000);
  });

  it('act stamps not_after = now + timeout - margin; request never does', async () => {
    const w = fakeWorker((env) => echo(env));
    const bridge = await mk(w);
    const t0 = Date.now();
    await bridge.act(createAttemptScope('j-na', 1), 'listing.run', {}, 3000);
    const t1 = Date.now();
    const na = (w.sent[0] as BridgeEnvelope & { not_after?: unknown }).not_after;
    expect(typeof na).toBe('number');
    expect(na as number).toBeGreaterThanOrEqual(t0 + 3000 - ACT_STALE_MARGIN_MS);
    expect(na as number).toBeLessThanOrEqual(t1 + 3000 - ACT_STALE_MARGIN_MS);
    await bridge.request(createInspectionScope(), 'listing.status', {}, 3000);
    expect('not_after' in w.sent[1]!).toBe(false);
  });

  it('not_after is stamped after a slow worker acquire, not before it', async () => {
    const w = fakeWorker((env) => echo(env));
    const bridge = await createExtensionBridge(ctx, fixtureSpec(), {
      acquireWorker: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return w as unknown as Worker;
      },
    });
    const t0 = Date.now();
    await bridge.act(createAttemptScope('j-slow', 1), 'listing.run', {}, 3000);
    const na = (w.sent[0] as BridgeEnvelope & { not_after?: number }).not_after as number;
    expect(na).toBeGreaterThanOrEqual(t0 + 190 + 3000 - ACT_STALE_MARGIN_MS);
  });

  it.each([1000, 500, 0, -5])('timeoutMs %i throws before sending and does not consume the scope', async (timeoutMs) => {
    const w = fakeWorker((env) => echo(env));
    const bridge = await mk(w);
    const scope = createAttemptScope('j-guard', 1);
    await expect(bridge.act(scope, 'listing.run', {}, timeoutMs)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(w.calls).toBe(0);
    await bridge.act(scope, 'listing.run', {}, 3000);
    expect(w.calls).toBe(1);
  });

  it('a STALE performed:false reply is a definite failure with code STALE', async () => {
    const w = fakeWorker((env) => echo(env, { error: 'STALE', performed: false }));
    const bridge = await mk(w);
    const err = await bridge.act(createAttemptScope('j-stale', 1), 'listing.run', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionDefiniteFailureError);
    expect((err as ActionDefiniteFailureError).reason).toBe('STALE');
    expect((err as Error).message).toContain('STALE');
    expect(err).not.toBeInstanceOf(ActionOutcomeUnknownError);
  });
});

describe('bridge read kinds and request() guard', () => {
  it.each(['key.status', 'listing.status', 'inbox.read'] as const)('%s is a read kind with the once-only restart retry', async (kind) => {
    const w = fakeWorker((env, n) => {
      if (n === 1) throw new Error('Target closed');
      return echo(env, { ok: true });
    });
    const bridge = await mk(w);
    const r = await bridge.request(createInspectionScope(), kind, {});
    expect(r.body).toEqual({ ok: true });
    expect(w.calls).toBe(2);
  });

  it('request() refuses action kinds at runtime and sends nothing', async () => {
    const w = fakeWorker((env) => echo(env));
    const bridge = await mk(w);
    for (const kind of ['listing.run', 'reply.send']) {
      await expect(bridge.request(createTestScope(), kind as never, {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    expect(w.calls).toBe(0);
  });
});
