import type { BrowserContext } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../src/shared/log.js';
import type { BridgeEnvelope, ExtensionBridge } from '../src/worker/extension/bridge.js';
import type { ExtensionSpec } from '../src/worker/extension/spec.js';
import { createExtensionBridgeProvider, ExtensionNotReadyError, type ExtensionBridgeProviderOptions } from '../src/worker/extension/provider.js';
import { ExtensionError } from '../src/worker/extension/spec.js';

const SECRET = 'LICENSE-KEY-SECRET-12345';
const URL_LEAK = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/secret.html';
const spec: ExtensionSpec = { dir: '/x', expectedId: 'a'.repeat(32), expectedVersion: '1.2.3', treeSha256: '0'.repeat(64) };

type Reply = unknown | Error;
function fakeBridge(replies: { version?: Reply; key?: Reply }) {
  const kinds: string[] = [];
  const bridge = {
    id: 'b',
    version: '1.2.3',
    async request(_scope: unknown, kind: string) {
      kinds.push(kind);
      const r = kind === 'version' ? ('version' in replies ? replies.version : { version: '1.2.3' }) : ('key' in replies ? replies.key : { state: 'valid' });
      if (r instanceof Error) throw r;
      return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: r } as BridgeEnvelope;
    },
    async act() { throw new Error('provider must never act'); },
  } as unknown as ExtensionBridge;
  return { bridge, kinds };
}
const ctx = () => ({}) as unknown as BrowserContext;
function logs() {
  const lines: unknown[] = [];
  const logger: Logger = { log: (level, msg, fields) => void lines.push({ level, msg, fields }), child: () => logger };
  return { logger, lines };
}
function setup(replies: { version?: Reply; key?: Reply }, contexts?: BrowserContext[]) {
  const fake = fakeBridge(replies);
  const built: BrowserContext[] = [];
  const l = logs();
  const c = contexts ?? [ctx()];
  let i = 0;
  const provider = createExtensionBridgeProvider({
    contextFor: async () => c[Math.min(i++, c.length - 1)]!,
    spec,
    logger: l.logger,
    createBridge: async (context) => { built.push(context); return fake.bridge; },
  });
  return { provider, fake, built, l };
}
async function rejection(p: Promise<unknown>): Promise<ExtensionNotReadyError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(ExtensionNotReadyError); return e as ExtensionNotReadyError; }
  throw new Error('expected a rejection');
}

describe('extension bridge provider', () => {
  it('a valid key returns the bridge, version checked first', async () => {
    const s = setup({});
    expect(await s.provider('acc')).toBe(s.fake.bridge);
    expect(s.fake.kinds).toEqual(['version', 'key.status']);
  });

  it('the same context reuses one bridge; a new context builds a new one', async () => {
    const c1 = ctx(), c2 = ctx();
    const s = setup({}, [c1, c1, c2]);
    await s.provider('acc'); await s.provider('acc');
    expect(s.built).toEqual([c1]);
    await s.provider('acc');
    expect(s.built).toEqual([c1, c2]);
  });

  it('a version mismatch is final VERSION_MISMATCH', async () => {
    const e = await rejection(setup({ version: { version: '9.9.9' } }).provider('acc'));
    expect(e).toMatchObject({ final: true, code: 'VERSION_MISMATCH' });
  });

  it.each([
    ['absent', 'KEY_ABSENT'],
    ['invalid', 'KEY_INVALID'],
    ['revoked', 'KEY_REVOKED'],
  ])('key state %s is final %s', async (state, code) => {
    const e = await rejection(setup({ key: { state } }).provider('acc'));
    expect(e).toMatchObject({ final: true, code });
  });

  it.each<[string, Reply]>([
    ['error state', { state: 'error' }],
    ['unknown state word', { state: 'banana' }],
    ['malformed reply', 'nope'],
    ['null reply', null],
    ['thrown request', new Error(`boom ${SECRET} ${URL_LEAK}`)],
  ])('%s is not final KEY_CHECK_ERROR and drops the cached bridge', async (_n, key) => {
    const c = ctx();
    const s = setup({ key }, [c]);
    const e = await rejection(s.provider('acc'));
    expect(e).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
    await rejection(s.provider('acc'));
    expect(s.built).toEqual([c, c]); // rebuilt after the failure
  });

  it('a thrown version request is not final', async () => {
    const e = await rejection(setup({ version: new Error('timeout') }).provider('acc'));
    expect(e).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
  });

  it('a failing createBridge is not final', async () => {
    const provider = createExtensionBridgeProvider({ contextFor: async () => ctx(), spec, createBridge: async () => { throw new Error('no worker'); } });
    expect(await rejection(provider('acc'))).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
  });

  it('B1: the key gate runs on every call even when the bridge is cached', async () => {
    const kinds: string[] = [];
    const replies: { key: unknown } = { key: { state: 'valid' } };
    const bridge = {
      id: 'b', version: '1.2.3',
      async request(_s: unknown, kind: string) {
        kinds.push(kind);
        return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: kind === 'version' ? { version: '1.2.3' } : replies.key } as BridgeEnvelope;
      },
    } as unknown as ExtensionBridge;
    let built = 0;
    const c = ctx();
    const provider = createExtensionBridgeProvider({ contextFor: async () => c, spec, createBridge: async () => { built += 1; return bridge; } });
    expect(await provider('acc')).toBe(bridge);
    replies.key = { state: 'revoked' };
    expect(await rejection(provider('acc'))).toMatchObject({ final: true, code: 'KEY_REVOKED' });
    expect(built).toBe(1);
    expect(kinds).toEqual(['version', 'key.status', 'version', 'key.status']);
  });

  it('a final state keeps the cached bridge', async () => {
    const c = ctx();
    const s = setup({ key: { state: 'revoked' } }, [c]);
    await rejection(s.provider('acc'));
    await rejection(s.provider('acc'));
    expect(s.built).toEqual([c]);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('prototype-named state %s is non-final KEY_CHECK_ERROR, drops the cache, logs a string code', async (state) => {
    const c = ctx();
    const s = setup({ key: JSON.parse(`{"state": "${state}"}`) }, [c]);
    expect(await rejection(s.provider('acc'))).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
    await rejection(s.provider('acc'));
    expect(s.built).toEqual([c, c]);
    const fields = (s.l.lines[0] as { fields: { reason: unknown } }).fields;
    expect(fields.reason).toBe('KEY_CHECK_ERROR');
    expect(typeof fields.reason).toBe('string');
  });

  it.each<[string, Reply]>([
    ['numeric version', { version: 123 }],
    ['null body', null],
    ['missing field', {}],
  ])('malformed version reply (%s) is non-final KEY_CHECK_ERROR and drops the cache', async (_n, version) => {
    const c = ctx();
    const s = setup({ version }, [c]);
    expect(await rejection(s.provider('acc'))).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
    await rejection(s.provider('acc'));
    expect(s.built).toEqual([c, c]);
  });

  it('VERSION_MISMATCH does not send key.status', async () => {
    const s = setup({ version: { version: '9.9.9' } });
    await rejection(s.provider('acc'));
    expect(s.fake.kinds).toEqual(['version']);
  });

  it('createBridge throwing ExtensionError EXTENSION_VERSION_MISMATCH is final VERSION_MISMATCH', async () => {
    const provider = createExtensionBridgeProvider({ contextFor: async () => ctx(), spec, createBridge: async () => { throw new ExtensionError('EXTENSION_VERSION_MISMATCH', 'loaded 0.0.1'); } });
    expect(await rejection(provider('acc'))).toMatchObject({ final: true, code: 'VERSION_MISMATCH' });
  });

  it('other ExtensionError codes and plain errors from createBridge or contextFor stay non-final', async () => {
    const p1 = createExtensionBridgeProvider({ contextFor: async () => ctx(), spec, createBridge: async () => { throw new ExtensionError('EXTENSION_NOT_LOADED'); } });
    expect(await rejection(p1('acc'))).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
    const p2 = createExtensionBridgeProvider({ contextFor: async () => { throw new ExtensionError('EXTENSION_VERSION_MISMATCH'); }, spec });
    expect(await rejection(p2('acc'))).toMatchObject({ final: false, code: 'KEY_CHECK_ERROR' });
  });

  it('no key material, reply body or URL reaches an error message or a log call', async () => {
    const cases: Array<{ version?: Reply; key?: Reply }> = [
      { key: { state: 'revoked', key: SECRET, url: URL_LEAK } },
      { key: { state: 'valid', key: SECRET } },
      { key: { state: 'error', detail: SECRET } },
      { key: new Error(`${SECRET} ${URL_LEAK}`) },
      { version: { version: `${SECRET}` } },
      { key: `${SECRET}` },
    ];
    for (const replies of cases) {
      const s = setup(replies);
      let text = '';
      try { await s.provider('acc'); } catch (e) { text += `${(e as Error).name} ${(e as Error).message} ${(e as Error).stack ?? ''} ${JSON.stringify(e)}`; }
      text += JSON.stringify(s.l.lines);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('chrome-extension://');
    }
  });
  describe('contextFor and create guards', () => {
    const build = (contextFor: () => Promise<BrowserContext>, createBridge: ExtensionBridgeProviderOptions['createBridge']) => {
      const l = logs();
      return { l, provider: createExtensionBridgeProvider({ contextFor, spec, logger: l.logger, createBridge }) };
    };
    for (const [name, value] of [['undefined', undefined], ['null', null], ['a string', 'ctx'], ['a number', 7]] as const) {
      it(`contextFor resolving to ${name} is a non-final KEY_CHECK_ERROR`, async () => {
        let created = 0;
        const b = build(async () => value as unknown as BrowserContext, async () => { created += 1; return fakeBridge({}).bridge; });
        const e = await rejection(b.provider('acc'));
        expect([e.code, e.final]).toEqual(['KEY_CHECK_ERROR', false]);
        expect(created).toBe(0);
      });
    }
    it('a synchronous throw from createBridge is a non-final KEY_CHECK_ERROR and nothing is cached', async () => {
      const c = ctx();
      let calls = 0;
      const fake = fakeBridge({});
      const b = build(async () => c, ((): Promise<ExtensionBridge> => {
        calls += 1;
        if (calls === 1) throw new Error(`boom ${SECRET} ${URL_LEAK}`);
        return Promise.resolve(fake.bridge);
      }) as ExtensionBridgeProviderOptions['createBridge']);
      const e = await rejection(b.provider('acc'));
      expect([e.code, e.final]).toEqual(['KEY_CHECK_ERROR', false]);
      expect(JSON.stringify([e.message, b.l.lines])).not.toContain(SECRET);
      expect(JSON.stringify([e.message, b.l.lines])).not.toContain('chrome-extension://');
      expect(await b.provider('acc')).toBe(fake.bridge); // not cached: the second call builds again
      expect(calls).toBe(2);
    });
    it('a synchronous EXTENSION_VERSION_MISMATCH from createBridge is final VERSION_MISMATCH', async () => {
      const b = build(async () => ctx(), (() => { throw new ExtensionError('EXTENSION_VERSION_MISMATCH', 'x'); }) as ExtensionBridgeProviderOptions['createBridge']);
      const e = await rejection(b.provider('acc'));
      expect([e.code, e.final]).toEqual(['VERSION_MISMATCH', true]);
    });
  });
});
