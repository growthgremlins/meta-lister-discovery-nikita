/**
 * Production extension bridge provider (Cycle 3). Gives the executor one bridge per account's BrowserContext and
 * refuses to hand it out unless the extension is the pinned version and its license key is valid. The key gate runs on
 * every call: a revoked key stops the next job before anything is sent. Only codes are ever logged or thrown; never the
 * key, a reply body, a URL or anything read from extension storage.
 */
import type { BrowserContext } from 'playwright';
import { silentLogger, type Logger } from '../../shared/log.js';
import { createInspectionScope } from '../operator/scopes.js';
import { createExtensionBridge, type BridgeOptions, type ExtensionBridge } from './bridge.js';
import { ExtensionError, type ExtensionSpec } from './spec.js';

export type ExtensionNotReadyCode = 'KEY_ABSENT' | 'KEY_INVALID' | 'KEY_REVOKED' | 'VERSION_MISMATCH' | 'KEY_CHECK_ERROR';

/** `final: true` means retrying cannot help until someone fixes the license or extension; `false` is a transient check failure. */
export class ExtensionNotReadyError extends Error {
  constructor(readonly code: ExtensionNotReadyCode, readonly final: boolean) {
    super(`EXTENSION_NOT_READY: ${code}`);
    this.name = 'ExtensionNotReadyError';
  }
}

export interface ExtensionBridgeProviderOptions {
  /** The account's live Playwright context. */
  contextFor: (accountId: string) => Promise<BrowserContext>;
  spec: ExtensionSpec;
  bridgeOptions?: BridgeOptions;
  /** Test seam; defaults to createExtensionBridge. */
  createBridge?: (context: BrowserContext, spec: ExtensionSpec, opts?: BridgeOptions) => Promise<ExtensionBridge>;
  logger?: Logger;
}

// A Map, not an object: a reply state such as 'constructor' or '__proto__' must never resolve to an inherited member.
const FINAL_KEY_STATES = new Map<string, ExtensionNotReadyCode>([['absent', 'KEY_ABSENT'], ['invalid', 'KEY_INVALID'], ['revoked', 'KEY_REVOKED']]);

export function createExtensionBridgeProvider(o: ExtensionBridgeProviderOptions): (accountId: string) => Promise<ExtensionBridge> {
  const logger = o.logger ?? silentLogger;
  const create = o.createBridge ?? createExtensionBridge;
  const cache = new WeakMap<BrowserContext, Promise<ExtensionBridge>>();

  const notReady = (code: ExtensionNotReadyCode, final: boolean): ExtensionNotReadyError => {
    logger.log('warn', 'extension not ready', { reason: code, final });
    return new ExtensionNotReadyError(code, final);
  };

  return async (accountId: string) => {
    let context: BrowserContext;
    try {
      context = await o.contextFor(accountId);
    } catch {
      throw notReady('KEY_CHECK_ERROR', false);
    }
    // A WeakMap key must be an object; anything else (undefined, null, a primitive) is a failed context lookup.
    if (typeof context !== 'object' || context === null) throw notReady('KEY_CHECK_ERROR', false);
    let pending = cache.get(context);
    if (!pending) {
      // The async wrapper turns a synchronous throw from create into a rejection, handled (and dropped) below.
      pending = (async () => create(context, o.spec, o.bridgeOptions))();
      cache.set(context, pending);
    }
    const drop = () => {
      if (cache.get(context) === pending) cache.delete(context);
    };
    let bridge: ExtensionBridge;
    let version: unknown;
    let state: unknown;
    try {
      bridge = await pending;
      version = ((await bridge.request(createInspectionScope(), 'version', {})).body as { version?: unknown } | null)?.version;
      if (version === o.spec.expectedVersion) {
        state = ((await bridge.request(createInspectionScope(), 'key.status', {})).body as { state?: unknown } | null)?.state;
      }
    } catch (err) {
      drop();
      if (err instanceof ExtensionError && err.code === 'EXTENSION_VERSION_MISMATCH') throw notReady('VERSION_MISMATCH', true);
      throw notReady('KEY_CHECK_ERROR', false);
    }
    if (version !== o.spec.expectedVersion) {
      if (typeof version === 'string') throw notReady('VERSION_MISMATCH', true);
      drop();
      throw notReady('KEY_CHECK_ERROR', false);
    }
    if (state === 'valid') return bridge;
    const code = typeof state === 'string' ? FINAL_KEY_STATES.get(state) : undefined;
    if (code) throw notReady(code, true);
    drop();
    throw notReady('KEY_CHECK_ERROR', false);
  };
}
